import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { eq } from 'drizzle-orm'

import { getDb } from '../db'
import { decision } from '../db/schema'
import { jobDeps } from '../factory/job-deps'
import { deliveredJob, whileHoldingRun } from '../factory/job-holder'
import {
  GUARDED_ATTEMPTS,
  failStoppedTask,
  logStopped,
  redelivered,
} from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'
import { deferJobWhileTerminal, holdJobForTerminal } from '../factory/task-writer'
import { deferJobAfterRefusal, deferJobWhilePaused } from '../factory/provider-pause-store'
import { sendBackWithdrawn } from '../factory/send-back'
import { runTask } from '../factory/run-task'
import { runContinuation } from '../factory/run-support'
import { startReadiness } from '../scheduler/start-readiness'

export default defineJob('run-task', {
  input: z.object({
    taskId: z.number().int().positive(),
    /** The panel decision that started this run: a request for changes carries what to change. */
    decisionId: z.number().int().positive().optional(),
    /** What to change when the factory itself sent the work back, as for required checks that failed. */
    feedback: z.string().max(4_000).optional(),
    /** Continue the branch an earlier run pushed before it finished, with nothing to change. */
    resume: z.boolean().optional(),
    /** Merge the integration branch into the work branch, which now passes the checks it had failed. */
    mergeBase: z.boolean().optional(),
    /** The feedback is the coordinator's decision on a review that did not converge, not a failure of the checks. */
    fromReview: z.boolean().optional(),
    /** The note is the owner's guidance: the run resumes the builder's stored session with it. */
    conversation: z.boolean().optional(),
  }),
  // A run that fails is recorded as the `failed` stage and goes to a person. Retrying it on its
  // own would spend the agent's budget again on the same issue.
  maxAttempts: GUARDED_ATTEMPTS,
  async handler({ input, signal, extendLease, attempt }) {
    // A send-back the owner withdrew does not run, even when a worker took its job before it was removed.
    if (input.decisionId && (await sendBackWithdrawn(getDb(), input.taskId, input.decisionId))) {
      console.log(JSON.stringify({ event: 'task_skipped', taskId: input.taskId, why: 'withdrawn' }))
      return
    }
    const jobId = await deliveredJob(getDb(), 'run-task', input, attempt)
    // The worker that ran this job stopped and its lease lapsed: the task fails for a person instead of running twice.
    // Only a run this job still holds: one it queued again, or that a newer job took, is left alone.
    if (redelivered(attempt)) {
      const ended = await failStoppedTask(getDb(), input.taskId, {
        job: 'run-task',
        attempt,
        event: 'run_stopped',
        jobId,
      })
      logStopped('run-task', attempt, { taskId: input.taskId }, ended)
      return
    }
    // This delivery holds the run until it ends, whether it runs the task or queues it again.
    await whileHoldingRun(getDb(), input.taskId, jobId, () => deliver(input, signal, extendLease))
  },
})

type RunTaskInput = {
  taskId: number
  decisionId?: number
  feedback?: string
  resume?: boolean
  mergeBase?: boolean
  fromReview?: boolean
  conversation?: boolean
}

/** One delivery of the job: the run waits in the queue while it cannot start, and runs the task otherwise. */
async function deliver(
  input: RunTaskInput,
  signal: AbortSignal,
  extendLease: (seconds?: number) => Promise<void>,
): Promise<void> {
  // A terminal is the task's one writer: the job waits in the queue until it closes.
  if (await deferJobWhileTerminal(getDb(), { name: 'run-task', input, taskId: input.taskId }))
    return

  // The lease is two minutes and a run up to half an hour: renew it while the run is alive.
  await withLeaseHeartbeat(extendLease, async () => {
    // A first run's issue is judged before any sandbox starts, even when no pass of the scheduler saw it queued;
    // in `auto` a task that is not ready is held back here and this job ends.
    if (await startReadiness(input.taskId, input)) {
      console.log(JSON.stringify({ event: 'task_held', taskId: input.taskId, why: 'readiness' }))
      return
    }
    // Asking the owner needs no sandbox. Only a run that can proceed should claim the provider probe.
    if (await deferJobWhilePaused({ name: 'run-task', input, taskId: input.taskId })) return
    const deps = await jobDeps(input.taskId)
    const [decided] = input.decisionId
      ? await getDb().select().from(decision).where(eq(decision.id, input.decisionId))
      : []
    const continuation = runContinuation(
      decided,
      input.feedback,
      input.resume,
      input.mergeBase,
      input.fromReview,
      input.conversation,
    )
    const result = await runTask(deps, input.taskId, signal, continuation)
    // The provider refused the sandbox for credit: the same input runs again after the pause.
    if (result.status === 'held') {
      await holdJobForTerminal({ name: 'run-task', input, taskId: input.taskId })
      return
    }
    if (result.status === 'deferred') {
      await deferJobAfterRefusal({ name: 'run-task', input, taskId: input.taskId })
      return
    }
    console.log(JSON.stringify({ event: 'task_finished', taskId: input.taskId, ...result }))
  })
}
