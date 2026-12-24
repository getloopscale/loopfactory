import { AsyncLocalStorage } from 'node:async_hooks'
import { and, desc, eq, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { setting, stageEvent, task } from '../db/schema'
import { isInvocation, workerKey } from '../self-deploy/drain-record'

/**
 * Which delivery holds a piece of work (#948). A job delivered again knows only the task or the session it was
 * queued for, so the work records the job that took it: a redelivery fails only what is still its own, never the
 * run, turn or message a newer job holds.
 */
export type Holder = {
  /** The job that took the work, or null when no delivery recorded itself. */
  jobId: string | null
  /** That delivery ended on its own, so what it left is not its to fail. Work that ends with its state leaves it out. */
  ended?: boolean
}

/**
 * The id of the job this handler is a delivery of. LoopZero gives a handler its `attempt` but not its job
 * (to be filed on getloopscale/loopzero), so it is read from the queue: the one row of that name under a lease,
 * on that attempt, whose input holds the handler's. Null when no row or more than one matches, since a guess
 * would name another job's work.
 */
export async function deliveredJob(
  db: Database,
  name: string,
  input: Record<string, unknown>,
  attempt: number,
): Promise<string | null> {
  const found = await db.execute<{ id: string }>(
    sql`select id from loopzero_jobs
        where name = ${name} and attempts = ${attempt} and failed_at is null and locked_until > now()
          and input @> ${JSON.stringify(input)}::jsonb
        limit 2`,
  )
  return found.rows.length === 1 ? found.rows[0]!.id : null
}

/**
 * Why the work is not the redelivered job's to fail, or undefined when it is. Work with no recorded holder, or a
 * job that could not be told apart, is failed as it always was: nothing says another delivery has it.
 */
export function heldByAnother(
  holder: Holder,
  jobId: string | null | undefined,
): string | undefined {
  if (!jobId || !holder.jobId) return undefined
  if (holder.jobId !== jobId) return `the work is held by job ${holder.jobId}, not ${jobId}`
  return holder.ended
    ? `the delivery of job ${jobId} that held the work ended on its own`
    : undefined
}

/** Records the delivery that takes the task's run. A job that could not be told apart records no holder. */
export async function holdRun(
  db: Pick<Database, 'update' | 'insert'>,
  taskId: number,
  jobId: string | null,
  invocation = process.env.INVOCATION_ID,
): Promise<void> {
  await db.update(task).set({ runJobId: jobId, runJobEndedAt: null }).where(eq(task.id, taskId))
  if (jobId && invocation && isInvocation(invocation)) {
    await db.insert(setting).values({ key: workerKey(jobId), value: invocation })
  }
}

/** Records that the delivery ended on its own, while the run is still the one it recorded. */
export async function endRunHold(
  db: Database,
  taskId: number,
  jobId: string | null,
): Promise<void> {
  if (!jobId) return
  await db
    .update(task)
    .set({ runJobEndedAt: sql`now()` })
    .where(and(eq(task.id, taskId), eq(task.runJobId, jobId)))
  if (process.env.INVOCATION_ID) await db.delete(setting).where(eq(setting.key, workerKey(jobId)))
}

// A restart replaces the stage and overlapping deliveries may have no identifiable job ID.
// The cancellation event survives both, and belongs to the task even before its next job starts.
const runContext = new AsyncLocalStorage<{ taskId: number; cancellationId: number }>()

async function lastCancellation(db: Pick<Database, 'select'>, taskId: number): Promise<number> {
  const [event] = await db
    .select({ id: stageEvent.id })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'cancelled')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  return event?.id ?? 0
}

/** Called with the task locked, before recording a stage on behalf of this delivery. */
export async function cancelledDuringRun(db: Database, taskId: number): Promise<boolean> {
  const held = runContext.getStore()
  return held?.taskId === taskId && (await lastCancellation(db, taskId)) > held.cancellationId
}

/** Runs `work` as the delivery that holds the task's run, and records its end however `work` ends. */
export async function whileHoldingRun<T>(
  db: Database,
  taskId: number,
  jobId: string | null,
  work: () => Promise<T>,
): Promise<T> {
  const cancellationId = await db.transaction(async (tx) => {
    // The holder update locks the task against withdrawal until we have read its history.
    await holdRun(tx, taskId, jobId)
    return lastCancellation(tx, taskId)
  })
  try {
    return await runContext.run({ taskId, cancellationId }, work)
  } finally {
    await endRunHold(db, taskId, jobId)
  }
}
