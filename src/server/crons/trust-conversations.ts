import { defineCron } from 'loopzero/server/cron'

import { getDb } from '../db'
import { mainProcessOnly } from '../factory/worker-only'
import { trustDestination } from '../trust/contract'
import { endedConversations, queueConversations } from '../trust/conversation-store'

/**
 * Sends the factory's ended conversations to the trust layer's observation plane (#1959): the owner's chats with the
 * panel's assistants once they have been untouched for 30 minutes, and every pass and message to a stopped agent of
 * the period that its destination has not got yet (one whose queue or job failed, or a move to another tenant). Each
 * is queued once per destination (`trust/conversation-store.ts`). With the trust layer off nothing is read.
 */
export default defineCron('trust-conversations', {
  schedule: '*/10 * * * *',
  concurrency: 'forbid',
  handler: mainProcessOnly(async () => {
    const destination = trustDestination()
    if (!destination) return
    const db = getDb()
    const queued = await queueConversations(db, await endedConversations(db, destination))
    if (queued > 0) console.log(JSON.stringify({ event: 'trust_conversations_queued', queued }))
  }),
})
