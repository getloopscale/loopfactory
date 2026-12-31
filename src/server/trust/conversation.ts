/**
 * The conversations the factory holds, as the trust layer's observation plane reads them (#1959): an agent pass's
 * transcript, the owner's messages to a stopped task's agent and their answers, and the owner's chats with the
 * panel's assistants. Every text passes through `redactSecrets` here, whatever was redacted when it was stored, so
 * only redacted text leaves the factory. Only the `export-conversation` job sends what these build.
 */

import { asc, eq } from 'drizzle-orm'

import type { Database } from '../db'
import { agentMessage, chat, chatMessage } from '../db/schema'
import { redactSecrets } from '../factory/transcript'
import { loadPass } from '../trace/record'
import type { PassEvent } from '../trace/spans'

import type { TrustConversation, TrustMessage } from './client'

/** A conversation the factory can send: which source, and which row of it. */
export type ConversationRef =
  | { kind: 'pass'; runId: number }
  | { kind: 'message'; messageId: number }
  /** The chat's messages from position `from` (those already sent stay out) up to `messages`. */
  | { kind: 'chat'; chatId: string; from: number; messages: number }

const iso = (at: Date | null | undefined) => (at ? at.toISOString() : null)

const said = (
  role: TrustMessage['role'],
  content: string,
  at: Date | null = null,
): TrustMessage => ({
  role,
  content: redactSecrets(content),
  at: iso(at),
})

/**
 * The conversation id the trust layer knows a source by; a later send of the same source names the same one. A chat
 * continued after it was sent is sent again as a conversation of its own, `chat-<id>@<count>`, holding only what was
 * said since, so the trust layer never counts a message twice.
 */
export function conversationIdOf(ref: ConversationRef): string {
  if (ref.kind === 'pass') return `pass-${ref.runId}`
  if (ref.kind === 'message') return `task-message-${ref.messageId}`
  return `chat-${ref.chatId}@${ref.messages}`
}

/** A pass's stored steps: what the agent said, each tool it called and what came back. Costs are not words. */
export function passConversation(
  runId: number,
  taskId: number,
  events: readonly PassEvent[],
): TrustConversation {
  const messages = events.flatMap((event): TrustMessage[] => {
    if (event.kind === 'message') return [said('assistant', event.content, event.at)]
    if (event.kind === 'tool_use') {
      return [said('assistant', `${event.tool ?? 'tool'}: ${event.content}`, event.at)]
    }
    if (event.kind === 'tool_result' || event.kind === 'error') {
      return [said('tool', event.content, event.at)]
    }
    return []
  })
  return {
    conversationId: conversationIdOf({ kind: 'pass', runId }),
    source: 'agent_pass',
    taskId,
    startedAt: iso(events[0]?.at),
    endedAt: iso(events.at(-1)?.at),
    messages,
  }
}

type MessageRow = Pick<
  typeof agentMessage.$inferSelect,
  'id' | 'taskId' | 'text' | 'answer' | 'createdAt' | 'answeredAt'
>

/** What the owner wrote to a stopped task's agent, and its answer when there is one. */
export function messageConversation(row: MessageRow): TrustConversation {
  return {
    conversationId: conversationIdOf({ kind: 'message', messageId: row.id }),
    source: 'task_conversation',
    taskId: row.taskId,
    startedAt: iso(row.createdAt),
    endedAt: iso(row.answeredAt),
    messages: [
      said('user', row.text, row.createdAt),
      ...(row.answer ? [said('assistant', row.answer, row.answeredAt)] : []),
    ],
  }
}

type ChatRow = { id: string; createdAt: Date; updatedAt: Date }
type ChatMessageRow = { role: 'user' | 'assistant' | 'system'; parts: Record<string, unknown>[] }

/** The text of a chat message's parts; a tool call or a file part carries no words to classify. */
const textOfParts = (parts: Record<string, unknown>[]) =>
  parts
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter((t) => t.trim() !== '')
    .join('\n')

/**
 * An owner's chat with a panel assistant, from position `from`: what an earlier send held stays out. The system's
 * own messages are the factory's prompt, not the talk.
 */
export function chatConversation(
  row: ChatRow,
  from: number,
  rows: readonly ChatMessageRow[],
): TrustConversation {
  const messages = rows.slice(from).flatMap((m): TrustMessage[] => {
    if (m.role === 'system') return []
    const content = textOfParts(m.parts)
    return content ? [said(m.role, content)] : []
  })
  return {
    conversationId: conversationIdOf({ kind: 'chat', chatId: row.id, from, messages: rows.length }),
    source: 'panel_chat',
    taskId: null,
    startedAt: iso(row.createdAt),
    endedAt: iso(row.updatedAt),
    messages,
  }
}

/** Reads the conversation a ref names, or undefined when it is gone or holds nothing to send. */
export async function loadConversation(
  db: Database,
  ref: ConversationRef,
): Promise<TrustConversation | undefined> {
  if (ref.kind === 'pass') {
    const pass = await loadPass(db, ref.runId)
    if (!pass) return undefined
    const conversation = passConversation(ref.runId, pass.task.id, pass.events)
    return conversation.messages.length > 0 ? conversation : undefined
  }
  if (ref.kind === 'message') {
    const [row] = await db.select().from(agentMessage).where(eq(agentMessage.id, ref.messageId))
    return row ? messageConversation(row) : undefined
  }
  const [row] = await db.select().from(chat).where(eq(chat.id, ref.chatId))
  if (!row) return undefined
  const rows = await db
    .select({ role: chatMessage.role, parts: chatMessage.parts })
    .from(chatMessage)
    .where(eq(chatMessage.chatId, ref.chatId))
    .orderBy(asc(chatMessage.position))
  // A message saved after the chat was queued waits for its own send.
  const conversation = chatConversation(row, ref.from, rows.slice(0, ref.messages))
  return conversation.messages.length > 0 ? conversation : undefined
}
