import { defineJob } from 'loopzero/server/jobs'

import { getDb } from '../db'
import { sendConversation } from '../trust/client'
import { loadConversation } from '../trust/conversation'
import {
  conversationKey,
  conversationRefSchema,
  releaseConversation,
} from '../trust/conversation-store'

/**
 * Sends one ended conversation, redacted, to the trust layer's `POST conversations` (#1959). Only this job calls
 * it: `factory/` and the run queue it (`trust/conversation-store.ts`). A conversation deleted since sends nothing.
 * The trust layer down, or its rate limit, fails the attempt and the queue retries it; once the attempts are spent the
 * record that it was sent is given back, so the next sweep of `trust-conversations` sends it again.
 */
export default defineJob('export-conversation', {
  input: conversationRefSchema,
  maxAttempts: 5,
  async handler({ input }) {
    const conversation = await loadConversation(getDb(), input)
    if (!conversation) return
    await sendConversation(conversation)
    console.log(
      JSON.stringify({
        event: 'trust_conversation_sent',
        key: conversationKey(input),
        messages: conversation.messages.length,
      }),
    )
  },
  async onFailed(failure) {
    const released = await releaseConversation(getDb(), failure.input)
    console.warn(
      JSON.stringify({ event: 'trust_conversation_failed', reason: failure.reason, released }),
    )
  },
})
