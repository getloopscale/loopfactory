/**
 * When a conversation reaches the trust layer (#1959): once it ends, from a job, never from the run. A pass is
 * queued when it is recorded (`recordPass`), a message to a stopped task's agent when its answer is stored
 * (`finish` in `factory/conversation.ts`), and a panel chat once it has been idle for `CHAT_IDLE_MS`. The
 * `trust-conversations` cron also sweeps every conversation that ended within `WINDOW_MS`, so one whose queue failed,
 * or whose job failed for good, is sent on its next tick.
 *
 * Each is recorded as sent per destination in `trace_sent`, under `trust:<host>` and a `trust-` key, like a trace
 * export: a second pass queues nothing, and a move to another tenant (another host) sends the period again. A job
 * that fails for good gives its record back (`releaseConversation`).
 */

import { and, count, eq, gte, isNotNull, like, lt, ne } from 'drizzle-orm'
import { z } from 'zod'

import type { Database } from '../db'
import { agentMessage, agentRun, chat, chatMessage, traceSent } from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { claimSent, releaseSent } from '../trace/sent-store'

import { trustDestination, type TrustEnv } from './contract'
import type { ConversationRef } from './conversation'

/** How long a chat stays untouched before it counts as ended. */
export const CHAT_IDLE_MS = 30 * 60_000

/** How far back the sweep looks: a conversation older than this was either sent or is out of the period. */
export const WINDOW_MS = 7 * 86_400_000

/** The input of the `export-conversation` job. */
export const conversationRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pass'), runId: z.number().int().positive() }),
  z.object({ kind: z.literal('message'), messageId: z.number().int().positive() }),
  z.object({
    kind: z.literal('chat'),
    chatId: z.string().min(1).max(200),
    from: z.number().int().nonnegative(),
    messages: z.number().int().positive(),
  }),
])

/**
 * The one key of a conversation's export. A chat's key holds its message count, so a chat the owner continues later
 * is sent again with only the messages after its last send (`chatRefsOf`).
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

const CHAT_KEY = /^trust-chat-(.+)@(\d+)$/

/**
 * The chats to send, from what each holds and the chat keys already sent to the destination: each from the message
 * after its last send, and none whose messages were all sent.
 */
export function chatRefsOf(
  chats: readonly { chatId: string; messages: number }[],
  sentKeys: readonly string[],
): ConversationRef[] {
  const sentUpTo = new Map<string, number>()
  for (const key of sentKeys) {
    const match = CHAT_KEY.exec(key)
    if (!match) continue
    const [, chatId, n] = match
    sentUpTo.set(chatId!, Math.max(sentUpTo.get(chatId!) ?? 0, Number(n)))
  }
  return chats.flatMap((c): ConversationRef[] => {
    const from = sentUpTo.get(c.chatId) ?? 0
    return c.messages > from ? [{ kind: 'chat', chatId: c.chatId, from, messages: c.messages }] : []
  })
}

/**
 * Every conversation that ended within `WINDOW_MS`: the passes of tasks, the messages to a stopped agent that are no
 * longer pending, and the chats untouched for `CHAT_IDLE_MS`, each chat from the message after its last send to the
 * destination. What was already sent there is left out when it is claimed (`queueConversations`).
 */
export async function endedConversations(
  db: Database,
  destination: string,
  now = new Date(),
): Promise<ConversationRef[]> {
  const since = new Date(now.getTime() - WINDOW_MS)
  const passes = await db
    .select({ runId: agentRun.id })
    .from(agentRun)
    .where(and(isNotNull(agentRun.taskId), gte(agentRun.at, since)))
  const messages = await db
    .select({ messageId: agentMessage.id })
    .from(agentMessage)
    .where(and(ne(agentMessage.delivery, 'pending'), gte(agentMessage.answeredAt, since)))
  const chats = await db
    .select({ chatId: chat.id, messages: count(chatMessage.position) })
    .from(chat)
    .innerJoin(chatMessage, eq(chatMessage.chatId, chat.id))
    .where(
      and(lt(chat.updatedAt, new Date(now.getTime() - CHAT_IDLE_MS)), gte(chat.updatedAt, since)),
    )
    .groupBy(chat.id)
  const sentChats = await db
    .select({ key: traceSent.key })
    .from(traceSent)
    .where(
      and(
        eq(traceSent.destination, trustSentDestination(destination)),
        like(traceSent.key, 'trust-chat-%'),
      ),
    )
  return [
    ...passes.map((p): ConversationRef => ({ kind: 'pass', runId: p.runId })),
    ...messages.map((m): ConversationRef => ({ kind: 'message', messageId: m.messageId })),
    ...chatRefsOf(
      chats.map((c) => ({ chatId: c.chatId, messages: Number(c.messages) })),
      sentChats.map((r) => r.key),
    ),
  ]
}

/**
 * Gives back the record that a job's conversation was sent to the current destination, when the job failed for good
 * (its `onFailed`): the next sweep sends it again. Answers whether a record was given back; an input that is not a
 * conversation, or the trust layer off, gives nothing back.
 */
export async function releaseConversation(
  db: Database,
  input: unknown,
  deps: Pick<QueueDeps, 'env' | 'release'> = {},
): Promise<boolean> {
  const ref = conversationRefSchema.safeParse(input)
  const host = trustDestination(deps.env ?? process.env)
  if (!ref.success || !host) return false
  await (deps.release ?? releaseSent)(db, trustSentDestination(host), [conversationKey(ref.data)])
  return true
}
