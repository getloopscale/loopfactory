import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import { jobDeps } from '../factory/job-deps'
import {
  failStoppedTask,
  logStopped,
  STOPPED_DELIVERIES,
  redelivered,
} from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'
import { mergeTask } from '../factory/merge-task'

export default defineJob('merge-task', {
  input: z.object({
    taskId: z.number().int().positive(),
    /** The commit the review approved, which the pull request is merged at. */
    sha: z.string().min(7).max(64),
  }),
  // A merge that fails is recorded as the `failed` stage, and the factory's retries take it from there, as
  // they do a run's. Retrying it here as well would merge twice what one failure left half done.
  maxAttempts: STOPPED_DELIVERIES,
  async handler({ input, extendLease, attempt }) {
    // The worker that ran this job stopped and its lease lapsed, perhaps after the pull request was opened or merged:
    // the task fails where it is, for a person to look at, instead of being merged again or acknowledged in `pr`.
    if (redelivered(attempt)) {
      const ended = await failStoppedTask(getDb(), input.taskId, {
        job: 'merge-task',
        attempt,
        event: 'merge_stopped',
        sha: input.sha,
      })
      logStopped('merge-task', attempt, { taskId: input.taskId, sha: input.sha }, ended)
      return
    }
    const deps = await jobDeps(input.taskId)

    // GitHub may be slow to answer; keep the lease while the merge is alive.
    await withLeaseHeartbeat(extendLease, async () => {
      const result = await mergeTask(deps, input.taskId, input.sha)
      console.log(JSON.stringify({ event: 'merge_finished', taskId: input.taskId, ...result }))
    })
  },
})
