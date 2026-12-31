/**
 * When a conversation reaches the trust layer (#1959): once it ends, from a job, never from the run. A pass is
 * queued when it is recorded (`recordPass`), a message to a stopped task's agent when its answer is stored
 * (`finish` in `factory/conversation.ts`), and a panel chat once it has been idle for `CHAT_IDLE_MS`
 * (`crons/trust-conversations.ts`).
 *
 * Each is recorded as sent per destination in `trace_sent`, under `trust:<host>` and a `trust-` key, like a trace
 * export: a second pass queues nothing, and a move to another tenant (another host) sends it again.
 */

import { and, count, eq, gte, lt } from 'drizzle-orm'
import { z } from 'zod'

import type { Database } from '../db'
import { chat, chatMessage } from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { claimSent, releaseSent } from '../trace/sent-store'

import { trustDestination, type TrustEnv } from './contract'
import type { ConversationRef } from './conversation'

/** How long a chat stays untouched before it counts as ended. */
export const CHAT_IDLE_MS = 30 * 60_000

/** How far back the chat sweep looks: a chat older than this was either sent or is out of the period. */
export const CHAT_WINDOW_MS = 7 * 86_400_000

/** The input of the `export-conversation` job. */
export const conversationRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pass'), runId: z.number().int().positive() }),
  z.object({ kind: z.literal('message'), messageId: z.number().int().positive() }),
  z.object({
    kind: z.literal('chat'),
    chatId: z.string().min(1).max(200),
    messages: z.number().int().nonnegative(),
  }),
])

/**
 * The one key of a conversation's export. A chat's key holds its message count, so a chat the owner continues later
 * is sent again, whole, under the same conversation id.
 */
export function conversationKey(ref: ConversationRef): string {
  if (ref.kind === 'pass') return `trust-pass-${ref.runId}`
  if (ref.kind === 'message') return `trust-message-${ref.messageId}`
  return `trust-chat-${ref.chatId}@${ref.messages}`
}

/** The destination a trust export is recorded under in `trace_sent`, apart from LoopTrace's on the same host. */
export const trustSentDestination = (host: string) => `trust:${host}`

export type EnqueueConversation = (ref: ConversationRef) => Promise<unknown>

export const queueConversationJob: EnqueueConversation = (ref) =>
  jobBackend().enqueue({
    name: 'export-conversation',
    input: ref,
    idempotencyKey: conversationKey(ref),
  })

export type QueueDeps = {
  env?: TrustEnv
  enqueue?: EnqueueConversation
  claim?: typeof claimSent
  release?: typeof releaseSent
}

/**
 * Claims each conversation for the current destination and queues the ones it had not sent there. Answers how many
 * were queued; with the trust layer off, none. A queue that fails gives its claim back, so a later pass sends it.
 */
export async function queueConversations(
  db: Database,
  refs: readonly ConversationRef[],
  deps: QueueDeps = {},
): Promise<number> {
  const host = trustDestination(deps.env ?? process.env)
  if (!host || refs.length === 0) return 0
  const destination = trustSentDestination(host)
  const claim = deps.claim ?? claimSent
  const release = deps.release ?? releaseSent
  const enqueue = deps.enqueue ?? queueConversationJob
  const claimed = new Set(
    await claim(
      db,
      destination,
      refs.map((ref) => conversationKey(ref)),
    ),
  )
  let queued = 0
  for (const ref of refs) {
    const key = conversationKey(ref)
    if (!claimed.has(key)) continue
    try {
      await enqueue(ref)
      queued += 1
    } catch (error) {
      await release(db, destination, [key])
      throw error
    }
  }
  return queued
}

/**
 * Queues one ended conversation, logging instead of throwing: the conversation is on record whatever the trust
 * layer's queue does, and the caller (a run, a delivery) must not fail for it.
 */
export async function queueEndedConversation(
  db: Database,
  ref: ConversationRef,
  deps: QueueDeps = {},
): Promise<void> {
  try {
    await queueConversations(db, [ref], deps)
  } catch (error) {
    console.warn(`trust_conversation_not_queued key=${conversationKey(ref)}: ${String(error)}`)
  }
}

/** The chats that ended: untouched for `CHAT_IDLE_MS`, within `CHAT_WINDOW_MS`, with at least one message. */
export async function endedChats(db: Database, now = new Date()): Promise<ConversationRef[]> {
  const rows = await db
    .select({ chatId: chat.id, messages: count(chatMessage.position) })
    .from(chat)
    .innerJoin(chatMessage, eq(chatMessage.chatId, chat.id))
    .where(
      and(
        lt(chat.updatedAt, new Date(now.getTime() - CHAT_IDLE_MS)),
        gte(chat.updatedAt, new Date(now.getTime() - CHAT_WINDOW_MS)),
      ),
    )
    .groupBy(chat.id)
  return rows.map((r) => ({ kind: 'chat', chatId: r.chatId, messages: Number(r.messages) }))
}
