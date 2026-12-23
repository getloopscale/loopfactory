import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { deliverPending, failStoppedDeliveries } from '../factory/conversation'
import { getDb } from '../db'
import { jobDeps } from '../factory/job-deps'
import { deliveredJob } from '../factory/job-holder'
import {
  logStopped,
  STOPPED_DELIVERIES,
  redelivered,
  WORKER_STOPPED,
} from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'
import { deferJobWhileTerminal } from '../factory/task-writer'
import { deferJobWhilePaused } from '../factory/provider-pause-store'

export default defineJob('conversation', {
  input: z.object({ taskId: z.number().int().positive() }),
  // A delivery spends the agent's budget, so like a run it does not retry on its own: a message says why it failed.
  maxAttempts: STOPPED_DELIVERIES,
  async handler({ input, signal, extendLease, attempt }) {
    // The worker that ran this job stopped: the message it had taken fails with that reason, and is not asked twice.
    // Only the message this job's own delivery claimed: one that another delivery holds stays pending.
    const jobId = await deliveredJob(getDb(), 'conversation', input, attempt)
    if (redelivered(attempt)) {
      const failed = await failStoppedDeliveries(getDb(), input.taskId, WORKER_STOPPED, jobId)
      logStopped('conversation', attempt, { taskId: input.taskId }, { failed })
      return
    }
    // While the sandbox provider refuses for credit, the messages wait in the queue.
    if (await deferJobWhilePaused({ name: 'conversation', input, taskId: input.taskId })) return
    // A terminal is the task's one writer: the job waits in the queue until it closes.
    if (await deferJobWhileTerminal(getDb(), { name: 'conversation', input, taskId: input.taskId }))
      return
    const deps = await jobDeps(input.taskId)
    await withLeaseHeartbeat(extendLease, async () => {
      const delivered = await deliverPending(deps, input.taskId, signal, jobId)
      console.log(
        JSON.stringify({
          event: 'conversation_delivered',
          taskId: input.taskId,
          messages: delivered.length,
          failed: delivered.filter((d) => d.delivery === 'failed').length,
        }),
      )
    })
  },
})
