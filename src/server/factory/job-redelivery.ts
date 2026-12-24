import { and, desc, eq } from 'drizzle-orm'

import type { Database } from '../db'
import { question, task, type TaskStage } from '../db/schema'

import { heldByAnother, type Holder } from './job-holder'
import { mergeForDelivery } from './merge-task'
import { enterStage } from './stages'
import { outcome, type Facts } from './transitions'

/**
 * Why a job of one attempt that was delivered again ends without doing its work. LoopZero's `dequeue` takes a
 * job whose lease lapsed again whatever its `max_attempts` (only `nack` compares them:
 * getloopscale/loopzero#11), so a job that declares `maxAttempts: 1` reads `attempt` itself.
 */
export const WORKER_STOPPED = 'the worker that ran this job stopped'

/**
 * A job is delivered more than once only when the lease of the worker that took it lapsed: every job the
 * factory queues again (a pause, a terminal, a busy session) is a new job, with an attempt of its own.
 */
export const redelivered = (attempt: number): boolean => attempt > 1

export type StoppedJob = {
  /** The job's name, kept on the failure. */
  job: string
  attempt: number
  /** `run_stopped` for a run (`run-task`, `resume-task`), `merge_stopped` for `merge-task`. */
  event: 'run_stopped' | 'merge_stopped'
  /** The commit a `merge-task` was queued to merge: a merge of another commit is not this job's. */
  sha?: string
  /** Evaluated merges may wait again at the same commit under a new approval. */
  eventId?: number
  /** The job this delivery is of (`deliveredJob`): a run another job holds, or that this one ended, is not failed. */
  jobId?: string | null
}

export type Stopped = { status: 'failed'; stage: TaskStage } | { status: 'skipped'; reason: string }

/**
 * Whether the task is still where the stopped job left it. `transitions.ts` says which stages are the job's,
 * and a merge job owns only the merge of its own commit (`waiting`, the sha of the task's last `merge` stage).
 * A run whose recorded `holder` is another job, or a delivery of this one that ended on its own, is not this
 * job's either (#948).
 */
export function decideStopped(
  row: Facts,
  job: StoppedJob,
  waiting?: string,
  holder: Holder = { jobId: null },
): Stopped {
  const allowed = outcome(row, job.event)
  if (allowed.kind !== 'action') return { status: 'skipped', reason: allowed.reason }
  const another = heldByAnother(holder, job.jobId)
  if (another) return { status: 'skipped', reason: another }
  if (job.sha && waiting !== job.sha) {
    return {
      status: 'skipped',
      reason: `the merge the task waits for is of ${waiting ?? 'no commit'}, not ${job.sha}`,
    }
  }
  return { status: 'failed', stage: row.stage }
}

/**
 * Records the `failed` stage of a task whose job was delivered again, with `WORKER_STOPPED` as its reason, so a
 * person sees it instead of a second run or a merge acknowledged with nothing done. The task's row is locked
 * while it is decided, and a task that moved on (cancelled, finished, sent back to another merge) is left alone.
 * The reason matches no automatic retry: a merge may already have changed GitHub, and a person looks first.
 */
export async function failStoppedTask(
  db: Database,
  taskId: number,
  job: StoppedJob,
): Promise<Stopped> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(task).where(eq(task.id, taskId)).for('update')
    if (!row) return { status: 'skipped', reason: `task ${taskId} does not exist` }
    const waiting = job.sha
      ? (await mergeForDelivery(tx, taskId, job.eventId))?.detail.sha
      : undefined
    const decided = decideStopped(row, job, waiting, {
      jobId: row.runJobId,
      ended: row.runJobEndedAt !== null,
    })
    if (decided.status === 'failed') {
      await enterStage(tx, taskId, 'failed', {
        failedAt: row.stage,
        error: WORKER_STOPPED,
        job: job.job,
        attempt: job.attempt,
      })
    }
    return decided
  })
}

/** The line a handler logs for a job it did not run again. */
export function logStopped(
  job: string,
  attempt: number,
  ids: Record<string, unknown>,
  ended: unknown,
) {
  console.log(JSON.stringify({ event: 'job_redelivered', job, attempt, ...ids, ended }))
}

/** What `giveBackStoppedResume` queues: a resume of the same question, under a key of its own. */
export type ReplacementResume = { taskId: number; questionId: number; idempotencyKey: string }

/** Runs `work` in one transaction with a `requeue` that queues a `resume-task` in the same transaction. */
export type InTransactionForResume = <T>(
  work: (tx: Database, requeue: (job: ReplacementResume) => Promise<void>) => Promise<T>,
) => Promise<T>

export type GivenBack =
  { status: 'requeued'; idempotencyKey: string } | { status: 'kept'; reason: string }

type QuestionRow = Pick<typeof question.$inferSelect, 'id' | 'origin' | 'answer' | 'resumedAt'>

/**
 * Whether a `resume-task` delivered again gives its claim back (#947). Its worker claimed the answer and stopped
 * before the run recorded a stage, so the task is still `waiting` with its newest question claimed. Only the
 * question the job names, of an agent, answered and claimed, and only while it is the task's newest one.
 */
export function decideGiveBack(
  stage: TaskStage,
  newest: QuestionRow | undefined,
  questionId: number,
): GivenBack {
  if (stage !== 'waiting') return { status: 'kept', reason: `the task is in ${stage}, not waiting` }
  if (!newest || newest.id !== questionId) {
    return { status: 'kept', reason: `question ${questionId} is not the task's newest question` }
  }
  if (newest.origin !== 'agent' || newest.answer === null || newest.resumedAt === null) {
    return { status: 'kept', reason: `question ${questionId} has no claimed answer to give back` }
  }
  return { status: 'requeued', idempotencyKey: replacementKey(questionId, newest.resumedAt) }
}

/** One key per claim: a retry of the same give-back queues nothing twice, and a later claim gets a key of its own. */
export const replacementKey = (questionId: number, claimedAt: Date) =>
  `resume-${questionId}-after-${claimedAt.getTime()}`

/**
 * Gives back the answer a stopped `resume-task` claimed and queues a new resume of it, in one transaction with the
 * task's row locked: the claim is cleared only if it is still the one the key names, so the new job claims the
 * answer and resumes the task. Anything else (`kept`) is left to `failStoppedTask`.
 */
export async function giveBackStoppedResume(
  inTransaction: InTransactionForResume,
  taskId: number,
  questionId: number,
): Promise<GivenBack> {
  return inTransaction(async (tx, requeue) => {
    const [row] = await tx.select().from(task).where(eq(task.id, taskId)).for('update')
    if (!row) return { status: 'kept', reason: `task ${taskId} does not exist` }
    const [newest] = await tx
      .select()
      .from(question)
      .where(eq(question.taskId, taskId))
      .orderBy(desc(question.id))
      .limit(1)
    const decided = decideGiveBack(row.stage, newest, questionId)
    if (decided.status !== 'requeued') return decided
    await tx
      .update(question)
      .set({ resumedAt: null })
      .where(and(eq(question.id, questionId), eq(question.resumedAt, newest!.resumedAt!)))
    await requeue({ taskId, questionId, idempotencyKey: decided.idempotencyKey })
    return decided
  })
}
