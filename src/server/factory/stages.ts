import { and, desc, eq, inArray } from 'drizzle-orm'

import type { Database } from '../db'
import { stageEvent, task, type TaskStage } from '../db/schema'

import { deployingUnderSharedLock, isBusy } from '../self-deploy/admission'

import { cancelledDuringRun } from './job-holder'
import { openTerminalOf, underWriterLock } from './terminal-lock'
import { outcome } from './transitions'

/** Columns of `task` that change together with the stage. */
export type TaskPatch = Partial<{
  headSha: string
  pullRequestUrl: string
  resolvedSha: string
  mergedSha: string
  awaitingCiSha: string | null
  integrationHeld: boolean
}>

/**
 * Moves a task to a stage and records that it did, in one transaction, so `task.stage` and the
 * `stage_event` history cannot disagree.
 */
export async function enterStage(
  db: Pick<Database, 'transaction'>,
  taskId: number,
  stage: TaskStage,
  detail?: Record<string, unknown>,
  patch: TaskPatch = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(stageEvent).values({ taskId, stage, detail: detail ?? null })
    await tx
      .update(task)
      .set({ stage, ...patch })
      .where(eq(task.id, taskId))
  })
}

/**
 * Adds to the task's newest `push` event the commit the push started from and the commit it pushed (#2041), so a
 * judge of the builder pass that pushed can be shown exactly that change. It writes no new event: the stage is
 * still the push the run entered.
 */
export async function notePushed(
  db: Pick<Database, 'select' | 'update'>,
  taskId: number,
  pushed: { from: string; sha: string },
): Promise<void> {
  const [event] = await db
    .select({ id: stageEvent.id, detail: stageEvent.detail })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'push')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  if (!event) return
  const detail = (event.detail ?? {}) as Record<string, unknown>
  await db
    .update(stageEvent)
    .set({ detail: { ...detail, from: pushed.from, sha: pushed.sha } })
    .where(eq(stageEvent.id, event.id))
}

/**
 * `enterStage` only while the task is still in one of `from`: the stage is claimed with a conditional update, so
 * a stage another transaction wrote since the caller last read the task (a cancel, above all) is never
 * overwritten. The event is recorded only when the claim took. Says whether it did.
 */
export async function enterStageFrom(
  db: Database,
  taskId: number,
  from: readonly TaskStage[],
  stage: TaskStage,
  detail?: Record<string, unknown>,
  patch: TaskPatch = {},
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const claimed = await tx
      .update(task)
      .set({ stage, ...patch })
      .where(and(eq(task.id, taskId), inArray(task.stage, [...from])))
      .returning({ id: task.id })
    if (claimed.length === 0) return false
    await tx.insert(stageEvent).values({ taskId, stage, detail: detail ?? null })
    return true
  })
}

/** A run reached a stage after its task was cancelled: it records nothing more and ends without failing it. */
export class TaskCancelled extends Error {
  constructor(
    readonly taskId: number,
    readonly reason: string,
  ) {
    super(`task ${taskId}: ${reason}`)
    this.name = 'TaskCancelled'
  }
}

/** A run reached its first stage while a terminal holds the task's one writer: it waits, and does not fail. */
export class TerminalHeld extends Error {
  constructor(readonly taskId: number) {
    super(`task ${taskId}: a terminal is open`)
    this.name = 'TerminalHeld'
  }
}

/**
 * A run reached its first busy stage while a deploy of production runs (#1188): the deploy restarts the workers and
 * may restore the database, so the run waits in the queue like one held by a terminal, and does not fail.
 */
export class DeployHeld extends TerminalHeld {
  constructor(taskId: number) {
    super(taskId)
    this.message = `task ${taskId}: production is being deployed`
    this.name = 'DeployHeld'
  }
}

/**
 * Throws `TaskCancelled` when `transitions.ts` does not let a run record a stage of this task (`run_step`).
 * The task's row stays locked until the caller's transaction ends, so a cancel cannot slip in between.
 */
export async function refuseUnlessRunMayRecord(tx: Database, taskId: number): Promise<void> {
  const [row] = await tx
    .select({ stage: task.stage })
    .from(task)
    .where(eq(task.id, taskId))
    .for('update')
  if (!row) throw new Error(`task ${taskId} does not exist`)
  const allowed = outcome({ stage: row.stage }, 'run_step')
  if (allowed.kind !== 'action') throw new TaskCancelled(taskId, allowed.reason)
  if (await cancelledDuringRun(tx, taskId))
    throw new TaskCancelled(taskId, 'the task was cancelled during this run')
}

/**
 * `enterStage` for a run: the stage is recorded only while the task may still take it, and a run whose task
 * was cancelled (its issue closed, or the factory label removed) gets `TaskCancelled` instead.
 */
export async function enterRunStage(
  db: Database,
  taskId: number,
  stage: TaskStage,
  detail?: Record<string, unknown>,
  patch: TaskPatch = {},
): Promise<void> {
  if (stage === 'sandbox') {
    // The run takes the task's writer here: "no terminal is open" and "the stage is a working one" are decided
    // together under the lock a terminal's reservation takes, so a terminal opened while the run waited for a
    // slot is seen now, and one asked for after this commit finds the stage working and is refused.
    await underWriterLock(db, taskId, async (tx) => {
      if (await openTerminalOf(tx, taskId)) throw new TerminalHeld(taskId)
      await refuseUnlessRunMayRecord(tx, taskId)
      // A task that is not busy yet becomes busy here: decided under the deploy's lock (`self-deploy/admission.ts`).
      const [row] = await tx.select({ stage: task.stage }).from(task).where(eq(task.id, taskId))
      if (row && !isBusy(row.stage) && (await deployingUnderSharedLock(tx)))
        throw new DeployHeld(taskId)
      await enterStage(tx, taskId, stage, detail, patch)
    })
    return
  }
  await db.transaction(async (tx) => {
    await refuseUnlessRunMayRecord(tx as never, taskId)
    await enterStage(tx as never, taskId, stage, detail, patch)
  })
}

/** What the trust layer's inline guard did on a stage, by the role of the passes it guarded (#1957). */
export type ToolGuardTally = {
  blocked: number
  modified: number
  /** The pass ran on an agent the guard cannot check while the trust layer is on. */
  unguarded?: boolean
}

/**
 * A stage's detail with a pass's guard counts added under `toolGuard`, by role. Counts already there for the role
 * (an earlier pass of the same stage) are summed; nothing else of the detail changes.
 */
export function withToolGuard(
  detail: unknown,
  role: string,
  counts: ToolGuardTally,
): Record<string, unknown> {
  const base =
    detail && typeof detail === 'object' && !Array.isArray(detail)
      ? (detail as Record<string, unknown>)
      : {}
  const recorded = (base.toolGuard ?? {}) as Record<string, Partial<ToolGuardTally>>
  const before = recorded[role] ?? {}
  return {
    ...base,
    toolGuard: {
      ...recorded,
      [role]: {
        blocked: (before.blocked ?? 0) + counts.blocked,
        modified: (before.modified ?? 0) + counts.modified,
        ...(counts.unguarded || before.unguarded ? { unguarded: true } : {}),
      },
    },
  }
}

/**
 * Records on the task's current stage how many of a pass's tool calls the trust layer blocked and modified: the
 * stage's latest event gets the counts in its detail (`withToolGuard`), so no new event changes the history.
 */
export async function addToolGuardCounts(
  db: Pick<Database, 'transaction'>,
  taskId: number,
  role: string,
  counts: ToolGuardTally,
): Promise<void> {
  if (counts.blocked === 0 && counts.modified === 0 && !counts.unguarded) return
  await db.transaction(async (tx) => {
    const [latest] = await tx
      .select({ id: stageEvent.id, detail: stageEvent.detail })
      .from(stageEvent)
      .where(eq(stageEvent.taskId, taskId))
      .orderBy(desc(stageEvent.id))
      .limit(1)
      .for('update')
    if (!latest) return
    await tx
      .update(stageEvent)
      .set({ detail: withToolGuard(latest.detail, role, counts) })
      .where(eq(stageEvent.id, latest.id))
  })
}
