import { defineCron } from 'loopzero/server/cron'

import { getDb } from '../db'
import { mainProcessOnly } from '../factory/worker-only'
import { dbConversationStore, sweepConversations } from '../trust/conversations'

/**
 * Queues the factory's finished conversations for the trust layer's observation plane (#1959): one
 * `send-conversation` job for each chat, agent message and agent pass the current tenant has not got. Nothing is
 * queued when the trust layer is off.
 */
export default defineCron('trust-conversations', {
  schedule: '*/5 * * * *',
  concurrency: 'forbid',
  // A worker-only process leaves the crons to the main one (see worker-only.ts).
  handler: mainProcessOnly(async () => {
    try {
      const queued = await sweepConversations(dbConversationStore(getDb()))
      if (queued) console.log(JSON.stringify({ event: 'trust_conversations_queued', queued }))
    } catch (error) {
      console.error(JSON.stringify({ event: 'trust_conversations_failed', error: String(error) }))
    }
  }),
})
