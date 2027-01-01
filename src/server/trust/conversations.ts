/**
 * The factory's conversations on their way to the trust layer's observation plane (#1959): the owner's chats with
 * the panel's assistant, each exchange with a stopped task's agent, and each agent pass's transcript. The
 * `trust-conversations` cron sweeps what ended and queues one `send-conversation` job per conversation, never from the
 * run; only that job sends. Every text is redacted here, so only redacted text leaves the factory.
 *
 * What a tenant got is recorded in `trace_sent` under its `trustDestination` (`trust:<host>:<fingerprint>`), so a
 * second sweep queues nothing, and a move to another tenant sends the last `TRUST_SWEEP_DAYS` again.
 */

import { and, asc, eq, gte, inArray, isNotNull, lte, sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { agentMessage, agentRun, chat, chatMessage, task, traceSent } from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { redactSecrets } from '../factory/transcript'
import { loadPass } from '../trace/record'
import type { PassEvent, PassTask } from '../trace/spans'
import { claimSent } from '../trace/sent-store'

import type { TrustConversation, TrustConversationMessage } from './client'
import { trustDestination, type TrustEnv } from './contract'

/** Where a conversation is kept in the factory. */
export const CONVERSATION_SOURCES = ['chat', 'message', 'pass'] as const
export type ConversationSource = (typeof CONVERSATION_SOURCES)[number]

/** One conversation to send: where it is kept, and the key its send is recorded under. */
export type ConversationRef = { source: ConversationSource; id: string; key: string }

/** How far back a sweep looks: the transcripts of passes are deleted after 30 days. */
export const TRUST_SWEEP_DAYS = 30
/** A chat has no end: one the owner left alone this long is taken as ended. A later answer sends it again. */
export const CHAT_IDLE_MS = 30 * 60_000
/** The most conversations one sweep queues; the next sweep takes the rest. */
export const SWEEP_LIMIT = 1_000

/** The job that sends one conversation. */
export const SEND_JOB = 'send-conversation'

/** The id the trust layer knows a conversation by, which its findings name back. */
export const conversationId = (source: ConversationSource, id: string) =>
  `loopfactory:${source}:${id}`

/** The source and id a conversation id names, or undefined for an id the factory did not send. */
export function parseConversationId(
  value: string | null | undefined,
): { source: ConversationSource; id: string } | undefined {
  const match = /^loopfactory:(chat|message|pass):(.+)$/.exec(value ?? '')
  return match ? { source: match[1] as ConversationSource, id: match[2]! } : undefined
}

const iso = (date: Date) => date.toISOString()

const present = <T>(value: T | undefined): value is T => value !== undefined

/** The `source` of every conversation the factory sends: with `externalId`, the key a re-ingest updates (#1961). */
export const TRUST_CONVERSATION_SOURCE = 'loopfactory'

/** A message before its place is known: its role, its text (not yet redacted), when it was said, and its kind. */
type Said = { role: TrustConversationMessage['role']; content: string; at?: Date; tool?: boolean }

/** The messages that hold text after redaction, numbered from 1 in order. */
function numbered(said: Said[]): TrustConversationMessage[] {
  const out: TrustConversationMessage[] = []
  for (const s of said) {
    const content = redactSecrets(s.content).trim()
    if (!content) continue
    const metadata = {
      ...(s.at ? { at: iso(s.at) } : {}),
      ...(s.tool ? { kind: 'tool' } : {}),
    }
    out.push({
      role: s.role,
      content,
      seq: out.length + 1,
      ...(Object.keys(metadata).length ? { metadata } : {}),
    })
  }
  return out
}

/** The body of `POST conversations`, or undefined when no message holds text. */
function conversation(
  source: ConversationSource,
  id: string,
  startedAt: Date,
  said: Said[],
): TrustConversation | undefined {
  const messages = numbered(said)
  if (messages.length === 0) return undefined
  return {
    source: TRUST_CONVERSATION_SOURCE,
    externalId: conversationId(source, id),
    startedAt: iso(startedAt),
    messages,
  }
}

/** The text a chat message shows, whatever else its parts carry. */
function chatText(parts: Record<string, unknown>[]): string {
  return parts
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

/** A chat of the owner with the panel's assistant, its user and assistant texts redacted. */
export function chatConversation(
  row: { id: string; createdAt: Date; updatedAt: Date },
  messages: { role: 'user' | 'assistant' | 'system'; parts: Record<string, unknown>[] }[],
): TrustConversation | undefined {
  return conversation(
    'chat',
    row.id,
    row.createdAt,
    messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'agent', content: chatText(m.parts) })),
  )
}

/** One message of the owner to a stopped task's agent and its answer, redacted. */
export function messageConversation(row: {
  id: number
  text: string
  answer: string | null
  createdAt: Date
  answeredAt: Date | null
}): TrustConversation | undefined {
  return conversation('message', String(row.id), row.createdAt, [
    { role: 'user', content: row.text, at: row.createdAt },
    { role: 'agent', content: row.answer ?? '', at: row.answeredAt ?? undefined },
  ])
}

/** What an agent pass said and did, step by step, as stored (already redacted, and redacted again here). */
export function passConversation(
  run: { id: number; at: Date },
  events: PassEvent[],
): TrustConversation | undefined {
  const said = events.flatMap((e): Said[] => {
    if (e.kind === 'message') return [{ role: 'agent', content: e.content, at: e.at }]
    if (e.kind === 'tool_use')
      return [{ role: 'agent', content: `${e.tool ?? 'tool'}: ${e.content}`, at: e.at, tool: true }]
    if (e.kind === 'tool_result')
      return [{ role: 'agent', content: e.content, at: e.at, tool: true }]
    return []
  })
  return conversation('pass', String(run.id), events[0]?.at ?? run.at, said)
}

/** What the sweep and the job read and write, so they are tested without a database. */
export interface ConversationStore {
  /** The conversations that ended since `since` (a chat idle since before `idleBefore`) not yet sent to `destination`. */
  finished(destination: string, since: Date, idleBefore: Date): Promise<ConversationRef[]>
  /** Claims the refs' keys for the destination and queues those it claimed. Returns how many it queued. */
  queue(destination: string, refs: ConversationRef[]): Promise<number>
}

/**
 * Queues every conversation that ended in the last `TRUST_SWEEP_DAYS` and that the current tenant has not got. Queues
 * nothing when the trust layer is off.
 */
export async function sweepConversations(
  store: ConversationStore,
  env: TrustEnv = process.env,
  now: Date = new Date(),
): Promise<number> {
  const destination = trustDestination(env)
  if (!destination) return 0
  const since = new Date(now.getTime() - TRUST_SWEEP_DAYS * 86_400_000)
  const idleBefore = new Date(now.getTime() - CHAT_IDLE_MS)
  const refs = await store.finished(destination, since, idleBefore)
  return refs.length ? store.queue(destination, refs) : 0
}

/** The key of a conversation's send, computed by the database so the sweep can leave out what was sent. */
const KEYS = {
  chat: sql<string>`'trust-chat-' || ${chat.id} || '-' || floor(extract(epoch from ${chat.updatedAt}) * 1000)::bigint`,
  message: sql<string>`'trust-message-' || ${agentMessage.id}`,
  pass: sql<string>`'trust-pass-' || ${agentRun.id}`,
} as const

const unsent = (destination: string, key: SQL<string>) =>
  sql`not exists (select 1 from ${traceSent} where ${traceSent.destination} = ${destination} and ${traceSent.key} = ${key})`

type Client = Parameters<ReturnType<typeof jobBackend>['enqueueInTransaction']>[0]

/** The sweep's store on the factory's database. */
export function dbConversationStore(db: Database): ConversationStore {
  return {
    async finished(destination, since, idleBefore) {
      const chats = await db
        .select({ id: chat.id, key: KEYS.chat })
        .from(chat)
        .where(
          and(
            gte(chat.updatedAt, since),
            lte(chat.updatedAt, idleBefore),
            sql`exists (select 1 from ${chatMessage} where ${chatMessage.chatId} = ${chat.id})`,
            unsent(destination, KEYS.chat),
          ),
        )
        .orderBy(asc(chat.updatedAt))
        .limit(SWEEP_LIMIT)
      const messages = await db
        .select({ id: agentMessage.id, key: KEYS.message })
        .from(agentMessage)
        .where(
          and(
            isNotNull(agentMessage.answeredAt),
            gte(agentMessage.answeredAt, since),
            unsent(destination, KEYS.message),
          ),
        )
        .orderBy(asc(agentMessage.id))
        .limit(SWEEP_LIMIT)
      const passes = await db
        .select({ id: agentRun.id, key: KEYS.pass })
        .from(agentRun)
        .where(
          and(isNotNull(agentRun.taskId), gte(agentRun.at, since), unsent(destination, KEYS.pass)),
        )
        .orderBy(asc(agentRun.id))
        .limit(SWEEP_LIMIT)
      return [
        ...chats.map((r) => ({ source: 'chat' as const, id: r.id, key: r.key })),
        ...messages.map((r) => ({ source: 'message' as const, id: String(r.id), key: r.key })),
        ...passes.map((r) => ({ source: 'pass' as const, id: String(r.id), key: r.key })),
      ].slice(0, SWEEP_LIMIT)
    },
    async queue(destination, refs) {
      const client = await getPool().connect()
      try {
        return await drizzle(client, { schema }).transaction(async (tx) => {
          const claimed = new Set(
            await claimSent(
              tx as unknown as Database,
              destination,
              refs.map((r) => r.key),
            ),
          )
          let queued = 0
          for (const ref of refs) {
            if (!claimed.has(ref.key)) continue
            await jobBackend().enqueueInTransaction(client as Client, {
              name: SEND_JOB,
              input: ref,
              idempotencyKey: ref.key,
            })
            queued++
          }
          return queued
        })
      } finally {
        client.release()
      }
    },
  }
}

/** One conversation as it is now, redacted, or undefined when it is gone or holds no text. */
export async function loadConversation(
  db: Database,
  ref: Pick<ConversationRef, 'source' | 'id'>,
): Promise<TrustConversation | undefined> {
  if (ref.source === 'chat') {
    const [row] = await db.select().from(chat).where(eq(chat.id, ref.id))
    if (!row) return undefined
    const messages = await db
      .select({ role: chatMessage.role, parts: chatMessage.parts })
      .from(chatMessage)
      .where(eq(chatMessage.chatId, ref.id))
      .orderBy(asc(chatMessage.position))
    return chatConversation(row, messages)
  }
  const id = Number(ref.id)
  if (!Number.isInteger(id)) return undefined
  if (ref.source === 'message') {
    const [row] = await db
      .select({ message: agentMessage })
      .from(agentMessage)
      .innerJoin(task, eq(task.id, agentMessage.taskId))
      .where(eq(agentMessage.id, id))
    return row ? messageConversation(row.message) : undefined
  }
  const pass = await loadPass(db, id)
  return pass ? passConversation(pass.run, pass.events) : undefined
}

/** The task each conversation names, by conversation id: a pass's or an agent message's task. */
export async function tasksOfConversations(
  db: Database,
  ids: readonly string[],
): Promise<Map<string, PassTask>> {
  const found = new Map<string, PassTask>()
  const refs = ids.map(parseConversationId).filter(present)
  const runIds = refs.filter((r) => r.source === 'pass').map((r) => Number(r.id))
  const messageIds = refs.filter((r) => r.source === 'message').map((r) => Number(r.id))
  const owner = { id: task.id, repository: task.repository, issueNumber: task.issueNumber }
  const valid = (list: number[]) => list.filter(Number.isInteger)
  if (valid(runIds).length) {
    const rows = await db
      .select({ ref: agentRun.id, owner })
      .from(agentRun)
      .innerJoin(task, eq(task.id, agentRun.taskId))
      .where(inArray(agentRun.id, valid(runIds)))
    for (const r of rows) found.set(conversationId('pass', String(r.ref)), r.owner)
  }
  if (valid(messageIds).length) {
    const rows = await db
      .select({ ref: agentMessage.id, owner })
      .from(agentMessage)
      .innerJoin(task, eq(task.id, agentMessage.taskId))
      .where(inArray(agentMessage.id, valid(messageIds)))
    for (const r of rows) found.set(conversationId('message', String(r.ref)), r.owner)
  }
  return found
}
