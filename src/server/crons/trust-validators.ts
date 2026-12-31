import { defineCron } from 'loopzero/server/cron'

import { mainProcessOnly } from '../factory/worker-only'
import { TrustRateLimited } from '../trust/client'
import { oncePerProcess, syncTrustValidators } from '../trust/sync'

const syncOnce = oncePerProcess(() => syncTrustValidators())

/**
 * Syncs the factory's own secret validators to the trust layer (#1958), once per process: at startup, and so after
 * every deploy, which restarts the factory. A failed sync is tried again on the next minute; nothing is sent when
 * the trust layer is off.
 */
export default defineCron('trust-validators', {
  schedule: '* * * * *',
  concurrency: 'forbid',
  // A worker-only process leaves the crons to the main one (see worker-only.ts).
  handler: mainProcessOnly(async () => {
    try {
      await syncOnce()
    } catch (error) {
      const event =
        error instanceof TrustRateLimited ? 'trust_validators_wait' : 'trust_validators_failed'
      console.error(JSON.stringify({ event, error: String(error) }))
    }
  }),
})
