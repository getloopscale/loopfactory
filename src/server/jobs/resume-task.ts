import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import { jobDeps } from '../factory/job-deps'
import {
  failStoppedTask,
  giveBackStoppedResume,
  logStopped,
  STOPPED_DELIVERIES,
  redelivered,
} from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'
import { deferJobWhileTerminal, holdJobForTerminal } from '../factory/task-writer'
import { deferJobAfterRefusal, deferJobWhilePaused } from '../factory/provider-pause-store'
import { inTransactionForResume } from '../factory/resume-queue'
import { resumeTask } from '../factory/run-task'

export default defineJob('resume-task', {
  input: z.object({
    taskId: z.number().int().positive(),
    questionId: z.number().int().positive(),
  }),
  // A resume spends the agent's budget again, so like `run-task` it does not retry on its own.
  maxAttempts: STOPPED_DELIVERIES,
  async handler({ input, signal, extendLease, attempt }) {
    // The worker that ran this job stopped and its lease lapsed. Stopped before the run left `waiting`, it gives the
    // answer back to a new resume (#947); stopped later, the task fails for a person instead of resuming twice.
    if (redelivered(attempt)) {
      const given = await giveBackStoppedResume(
        inTransactionForResume,
        input.taskId,
        input.questionId,
      )
      if (given.status === 'requeued') {
        logStopped('resume-task', attempt, { taskId: input.taskId }, given)
        return
      }
      const ended = await failStoppedTask(getDb(), input.taskId, {
        job: 'resume-task',
        attempt,
        event: 'run_stopped',
      })
      logStopped('resume-task', attempt, { taskId: input.taskId }, ended)
      return
    }
    // While the sandbox provider refuses for credit, the answer waits in the queue instead of failing the task.
    if (await deferJobWhilePaused({ name: 'resume-task', input, taskId: input.taskId })) return
    // A terminal is the task's one writer: the job waits in the queue until it closes.
    if (await deferJobWhileTerminal(getDb(), { name: 'resume-task', input, taskId: input.taskId }))
      return
    const deps = await jobDeps(input.taskId)

    await withLeaseHeartbeat(extendLease, async () => {
      const result = await resumeTask(deps, input.taskId, input.questionId, signal)
      if (result.status === 'held') {
        await holdJobForTerminal({ name: 'resume-task', input, taskId: input.taskId })
        return
      }
      if (result.status === 'deferred') {
        await deferJobAfterRefusal({ name: 'resume-task', input, taskId: input.taskId })
        return
      }
      console.log(
        JSON.stringify({
          event: 'task_resumed',
          taskId: input.taskId,
          questionId: input.questionId,
          ...result,
        }),
      )
    })
  },
})
