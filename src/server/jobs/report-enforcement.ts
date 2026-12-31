import { defineJob, RetryLaterError } from 'loopzero/server/jobs'

import { TrustRateLimited } from '../trust/client'
import { ENFORCEMENT_JOB, enforcementEventSchema, sendEnforcement } from '../trust/enforcement'

/**
 * Posts one enforcement event of the factory to the trust layer (#1960). It is queued under the event's key, so one
 * refusal is one job; a retry sends the same key, which the service keeps as one event.
 */
export default defineJob(ENFORCEMENT_JOB, {
  input: enforcementEventSchema,
  // The trust layer may be down: a failed post is retried by the queue.
  maxAttempts: 5,
  async handler({ input }) {
    try {
      const sent = await sendEnforcement(input)
      console.log(
        JSON.stringify({
          event: 'enforcement_reported',
          policy: input.policy,
          key: input.idempotencyKey,
          sent,
        }),
      )
    } catch (error) {
      // The console's rate limit is a wait, not a failed attempt of the post.
      if (error instanceof TrustRateLimited) {
        throw new RetryLaterError(error.message, Math.max(1, Math.ceil(error.retryAfterMs / 1000)))
      }
      throw error
    }
  },
})
