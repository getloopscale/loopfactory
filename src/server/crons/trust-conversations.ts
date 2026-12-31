import { defineCron } from 'loopzero/server/cron'

import { getDb } from '../db'
import { mainProcessOnly } from '../factory/worker-only'
import { trustDestination } from '../trust/contract'
import { endedChats, queueConversations } from '../trust/conversation-store'

/**
 * Sends the owner's ended chats with the panel's assistants to the trust layer's observation plane (#1959): a chat
 * untouched for 30 minutes has ended, and each is queued once per destination (`trust/conversation-store.ts`). With
 * the trust layer off nothing is read.
 */
export default defineCron('trust-conversations', {
  schedule: '*/10 * * * *',
  concurrency: 'forbid',
  handler: mainProcessOnly(async () => {
    if (!trustDestination()) return
    const db = getDb()
    const queued = await queueConversations(db, await endedChats(db))
    if (queued > 0) console.log(JSON.stringify({ event: 'trust_chats_queued', queued }))
  }),
})
