import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../db'

import {
  chatRefsOf,
  conversationKey,
  conversationRefSchema,
  queueConversations,
  queueEndedConversation,
  releaseConversation,
  trustSentDestination,
} from './conversation-store'
import type { ConversationRef } from './conversation'

const env = {
  FACTORY_TRUST_BASE_URL: 'https://app.getloopscale.com/v1/trust',
  FACTORY_TRUST_TOKEN: ['loopscale', 'live', 'k'.repeat(20)].join('_'),
}
const db = {} as Database

/** A `trace_sent` in memory: a claim answers only the keys it had not recorded for the destination. */
function sentTable() {
  const rows = new Set<string>()
  const claim = vi.fn(async (_db: Database, destination: string, keys: readonly string[]) =>
    keys.filter((key) => {
      const row = `${destination} ${key}`
      if (rows.has(row)) return false
      rows.add(row)
      return true
    }),
  )
  const release = vi.fn(async (_db: Database, destination: string, keys: readonly string[]) => {
    for (const key of keys) rows.delete(`${destination} ${key}`)
  })
  return { rows, claim, release }
}

const pass: ConversationRef = { kind: 'pass', runId: 12 }

describe('queueing a conversation for the trust layer', () => {
  it('names each conversation by one key', () => {
    expect(conversationKey(pass)).toBe('trust-pass-12')
    expect(conversationKey({ kind: 'message', messageId: 3 })).toBe('trust-message-3')
    expect(conversationKey({ kind: 'chat', chatId: 'c1', from: 2, messages: 4 })).toBe(
      'trust-chat-c1@4',
    )
    for (const ref of [pass, { kind: 'chat', chatId: 'c1', from: 2, messages: 4 }]) {
      expect(conversationRefSchema.parse(ref)).toEqual(ref)
    }
  })

  it('queues a finished conversation once per destination', async () => {
    const sent = sentTable()
    const enqueue = vi.fn(async () => undefined)
    expect(await queueConversations(db, [pass], { env, ...sent, enqueue })).toBe(1)
    expect(await queueConversations(db, [pass], { env, ...sent, enqueue })).toBe(0)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(pass)
    expect(sent.rows).toEqual(
      new Set([`${trustSentDestination('app.getloopscale.com')} trust-pass-12`]),
    )

    // Another tenant has not seen it: it is sent there again.
    const moved = { ...env, FACTORY_TRUST_BASE_URL: 'https://eu.getloopscale.com/v1/trust' }
    expect(await queueConversations(db, [pass], { env: moved, ...sent, enqueue })).toBe(1)
  })

  it('queues nothing with the trust layer off', async () => {
    const sent = sentTable()
    const enqueue = vi.fn()
    expect(await queueConversations(db, [pass], { env: {}, ...sent, enqueue })).toBe(0)
    expect(sent.claim).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('gives the claim back when the queue fails, and never fails its caller', async () => {
    const sent = sentTable()
    const enqueue = vi.fn(async () => {
      throw new Error('queue down')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(
      queueEndedConversation(db, pass, { env, ...sent, enqueue }),
    ).resolves.toBeUndefined()
    expect(sent.rows.size).toBe(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('trust_conversation_not_queued'))
    warn.mockRestore()
  })

  it('sends a chat from the message after its last send, and an unchanged one not at all', () => {
    const sent = ['trust-chat-c1@2', 'trust-chat-c1@4', 'trust-chat-c2@3', 'trust-chat-c10@9']
    expect(
      chatRefsOf(
        [
          { chatId: 'c1', messages: 6 },
          { chatId: 'c2', messages: 3 },
          { chatId: 'c3', messages: 2 },
        ],
        sent,
      ),
    ).toEqual([
      { kind: 'chat', chatId: 'c1', from: 4, messages: 6 },
      { kind: 'chat', chatId: 'c3', from: 0, messages: 2 },
    ])
  })

  it('gives the claim back when the job has failed for good, so the next sweep sends it again', async () => {
    const sent = sentTable()
    const enqueue = vi.fn(async () => undefined)
    await queueConversations(db, [pass], { env, ...sent, enqueue })
    expect(await releaseConversation(db, pass, { env, ...sent })).toBe(true)
    expect(await queueConversations(db, [pass], { env, ...sent, enqueue })).toBe(1)
    expect(enqueue).toHaveBeenCalledTimes(2)

    // An input that is not a conversation, or the trust layer off, gives nothing back.
    expect(await releaseConversation(db, { runId: 'x' }, { env, ...sent })).toBe(false)
    expect(await releaseConversation(db, pass, { env: {}, ...sent })).toBe(false)
  })
})
