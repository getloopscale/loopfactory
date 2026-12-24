import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { redelivered } from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'
import { prepareAccount } from '../panel/provider-account'

export default defineJob('prepare-e2b-account', {
  input: z.object({ id: z.string().uuid() }),
  // Reserve a recovery delivery for an expired build lease. It never rebuilds.
  maxAttempts: 2,
  async handler({ input, attempt, extendLease }) {
    await withLeaseHeartbeat(extendLease, () => prepareAccount(input.id, redelivered(attempt)))
  },
})
