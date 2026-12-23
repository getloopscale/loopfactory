import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'
import { evaluateChange } from '../factory/evaluate-change'
import { refused } from '../factory/evaluation-runner'
import { jobDeps } from '../factory/job-deps'
import { withLeaseHeartbeat } from '../factory/lease'

export default defineJob('evaluate-change', {
  input: z.object({
    taskId: z.number().int().positive(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    eventId: z.number().int().positive(),
  }),
  // A second delivery settles an interrupted evaluation without running the command again.
  maxAttempts: 2,
  async handler({ input, signal, extendLease, attempt }) {
    await withLeaseHeartbeat(extendLease, async () => {
      const deps = await jobDeps(input.taskId)
      await evaluateChange(
        deps,
        input,
        signal,
        attempt > 1 ? async () => refused('The evaluation worker stopped') : undefined,
      )
    })
  },
})
