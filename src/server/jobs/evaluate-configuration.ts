import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'
import { getDb } from '../db'
import { evaluateConfiguration, finishCheck } from '../evals/configuration-check'
import { redelivered } from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'

export default defineJob('evaluate-configuration', {
  input: z.object({ id: z.number().int().positive() }),
  // Reserve one delivery to close an expired lease. It never starts the paid check again.
  maxAttempts: 2,
  async handler({ input, attempt, extendLease, signal }) {
    if (redelivered(attempt)) {
      await finishCheck(getDb(), input.id, false)
      return
    }
    await withLeaseHeartbeat(extendLease, () =>
      evaluateConfiguration(getDb(), input.id, undefined, signal),
    )
  },
})
