import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'
import { getDb } from '../db'
import { evaluateConfiguration, finishCheck } from '../evals/configuration-check'
import { redelivered } from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'

export default defineJob('evaluate-configuration', {
  input: z.object({ id: z.number().int().positive() }),
  maxAttempts: 1,
  async handler({ input, attempt, extendLease }) {
    if (redelivered(attempt)) {
      await finishCheck(getDb(), input.id, false)
      return
    }
    await withLeaseHeartbeat(extendLease, () => evaluateConfiguration(getDb(), input.id))
  },
})
