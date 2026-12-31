import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import { releaseSent } from '../trace/sent-store'
import { sendTrustConversation, TrustOff, TrustRateLimited, TrustUnreached } from '../trust/client'
import { trustDestination } from '../trust/contract'
import { CONVERSATION_SOURCES, loadConversation, SEND_JOB } from '../trust/conversations'

/**
 * Sends one finished conversation, redacted, to the trust layer's observation plane (#1959). The
 * `trust-conversations` cron queued it and recorded it as sent to the current tenant (`trace_sent`). A wait for the
 * console's rate limit, or a trust layer that did not answer, gives that record back, so the next sweep queues the
 * conversation again; a refusal of the conversation itself keeps it, so it is not sent again and again.
 */
export default defineJob(SEND_JOB, {
  input: z.object({
    source: z.enum(CONVERSATION_SOURCES),
    id: z.string().min(1),
    key: z.string().min(1),
  }),
  maxAttempts: 1,
  async handler({ input }) {
    const conversation = await loadConversation(getDb(), input)
    // Deleted since, or nothing left to say: nothing to send.
    if (!conversation) return
    try {
      await sendTrustConversation(conversation)
    } catch (error) {
      const again =
        error instanceof TrustRateLimited ||
        error instanceof TrustOff ||
        (error instanceof TrustUnreached && (error.status === undefined || error.status >= 500))
      const destination = trustDestination()
      if (again && destination) await releaseSent(getDb(), destination, [input.key])
      console.warn(
        JSON.stringify({
          event: again ? 'trust_conversation_wait' : 'trust_conversation_refused',
          source: input.source,
          id: input.id,
          error: String(error),
        }),
      )
      return
    }
    console.log(
      JSON.stringify({ event: 'trust_conversation_sent', source: input.source, id: input.id }),
    )
  },
})
