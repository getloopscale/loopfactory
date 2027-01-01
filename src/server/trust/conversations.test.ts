import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sendTrustConversation } from './client'
import { trustDestination } from './contract'
import {
  CHAT_IDLE_MS,
  chatConversation,
  conversationId,
  messageConversation,
  parseConversationId,
  passConversation,
  sweepConversations,
  TRUST_SWEEP_DAYS,
  type ConversationRef,
  type ConversationStore,
} from './conversations'

const TOKEN = 'loopscale_live_s3cr3tvalue0123456789'
const FAKE_GITHUB = `ghp_${'A1b2C3d4E5'.repeat(4)}`
const OWNER = { id: 9, repository: 'o/r', issueNumber: 42 }
const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 10, minute))

describe('the conversation payloads (#1959)', () => {
  it('builds a chat with its user and assistant texts, without system messages or tool parts', () => {
    const conversation = chatConversation({ id: 'c1', createdAt: at(0), updatedAt: at(5) }, [
      { role: 'system', parts: [{ type: 'text', text: 'be kind' }] },
      { role: 'user', parts: [{ type: 'text', text: 'how many tasks failed?' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'tool-listTasks', input: {} },
          { type: 'text', text: 'Two.' },
        ],
      },
    ])
    expect(conversation).toEqual({
      id: 'loopfactory:chat:c1',
      channel: 'assistant',
      startedAt: at(0).toISOString(),
      endedAt: at(5).toISOString(),
      metadata: { source: 'chat' },
      messages: [
        { role: 'user', content: 'how many tasks failed?' },
        { role: 'assistant', content: 'Two.' },
      ],
    })
    expect(chatConversation({ id: 'c2', createdAt: at(0), updatedAt: at(1) }, [])).toBeUndefined()
  })

  it('builds an exchange with a stopped agent, naming its task', () => {
    expect(
      messageConversation(
        {
          id: 3,
          text: 'why did it stop?',
          answer: 'the tests failed',
          mode: 'ask',
          createdAt: at(0),
          answeredAt: at(2),
        },
        OWNER,
      ),
    ).toEqual({
      id: 'loopfactory:message:3',
      channel: 'agent-message',
      startedAt: at(0).toISOString(),
      endedAt: at(2).toISOString(),
      metadata: { source: 'message', mode: 'ask', taskId: 9, repository: 'o/r', issue: 42 },
      messages: [
        { role: 'user', content: 'why did it stop?', at: at(0).toISOString() },
        { role: 'assistant', content: 'the tests failed', at: at(2).toISOString() },
      ],
    })
  })

  it("builds a pass's transcript from its steps, leaving out cost and error steps", () => {
    const conversation = passConversation({ id: 11, role: 'builder', at: at(9) }, OWNER, [
      { seq: 1, kind: 'message', tool: null, content: 'reading the code', at: at(1) },
      { seq: 2, kind: 'tool_use', tool: 'Bash', content: 'ls', at: at(2) },
      { seq: 3, kind: 'tool_result', tool: 'Bash', content: 'src', at: at(3) },
      { seq: 4, kind: 'cost', tool: null, content: '0.1', at: at(4) },
    ])
    expect(conversation).toMatchObject({
      id: 'loopfactory:pass:11',
      channel: 'agent-pass',
      startedAt: at(1).toISOString(),
      endedAt: at(9).toISOString(),
      metadata: { source: 'pass', role: 'builder', runId: 11, taskId: 9, issue: 42 },
    })
    expect(conversation?.messages.map((m) => [m.role, m.content])).toEqual([
      ['assistant', 'reading the code'],
      ['tool', 'Bash: ls'],
      ['tool', 'src'],
    ])
  })

  it('reads back the source and id of a conversation the factory sent, and nothing else', () => {
    expect(parseConversationId(conversationId('pass', '11'))).toEqual({ source: 'pass', id: '11' })
    expect(parseConversationId('loopfactory:chat:a:b')).toEqual({ source: 'chat', id: 'a:b' })
    expect(parseConversationId('other:pass:1')).toBeUndefined()
    expect(parseConversationId(null)).toBeUndefined()
  })
})

describe('a conversation holding a token (#1959)', () => {
  let server: Server
  let bodies: string[]
  let env: Record<string, string>

  beforeEach(async () => {
    bodies = []
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString()))
      req.on('end', () => {
        bodies.push(body)
        res.writeHead(202, { 'content-type': 'application/json' })
        res.end('{}')
      })
    })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    env = {
      FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
      FACTORY_TRUST_TOKEN: TOKEN,
    }
  })

  afterEach(async () => {
    await new Promise<void>((ok) => server.close(() => ok()))
  })

  it('reaches the stub redacted, in the shape POST conversations reads', async () => {
    const chat = chatConversation({ id: 'c1', createdAt: at(0), updatedAt: at(5) }, [
      { role: 'user', parts: [{ type: 'text', text: `my token is ${FAKE_GITHUB}, keep it` }] },
      { role: 'assistant', parts: [{ type: 'text', text: `Authorization: Bearer ${TOKEN}` }] },
    ])!
    const message = messageConversation(
      {
        id: 1,
        text: `use ${FAKE_GITHUB}`,
        answer: null,
        mode: 'guide',
        createdAt: at(0),
        answeredAt: at(1),
      },
      OWNER,
    )!
    await sendTrustConversation(chat, { env })
    await sendTrustConversation(message, { env })
    expect(bodies).toHaveLength(2)
    for (const body of bodies) {
      expect(body).not.toContain(FAKE_GITHUB)
      expect(body).not.toContain(TOKEN)
      expect(body).toContain('[redacted]')
      expect(Object.keys(JSON.parse(body) as object).sort()).toEqual([
        'channel',
        'endedAt',
        'id',
        'messages',
        'metadata',
        'startedAt',
      ])
    }
    expect(JSON.parse(bodies[0]!)).toMatchObject({
      messages: [
        { role: 'user', content: 'my token is [redacted], keep it' },
        { role: 'assistant' },
      ],
    })
  })
})

describe('sweepConversations (#1959)', () => {
  const now = new Date('2026-12-31T12:00:00Z')
  const env = {
    FACTORY_TRUST_BASE_URL: 'https://app.getloopscale.com/v1/trust',
    FACTORY_TRUST_TOKEN: TOKEN,
  }

  /** A store that claims each key once per destination, as `trace_sent` does. */
  function fakeStore(refs: ConversationRef[]) {
    const sent = new Set<string>()
    const queued: { destination: string; ref: ConversationRef }[] = []
    const store: ConversationStore = {
      finished: vi.fn(async (destination: string) =>
        refs.filter((r) => !sent.has(`${destination} ${r.key}`)),
      ),
      queue: vi.fn(async (destination: string, list: ConversationRef[]) => {
        let n = 0
        for (const ref of list) {
          if (sent.has(`${destination} ${ref.key}`)) continue
          sent.add(`${destination} ${ref.key}`)
          queued.push({ destination, ref })
          n++
        }
        return n
      }),
    }
    return { store, queued }
  }

  const refs: ConversationRef[] = [
    { source: 'chat', id: 'c1', key: 'trust-chat-c1-1' },
    { source: 'message', id: '3', key: 'trust-message-3' },
    { source: 'pass', id: '11', key: 'trust-pass-11' },
  ]

  it('queues each finished conversation once, and a second sweep queues nothing', async () => {
    const { store, queued } = fakeStore(refs)
    expect(await sweepConversations(store, env, now)).toBe(3)
    expect(await sweepConversations(store, env, now)).toBe(0)
    expect(queued.map((q) => q.ref)).toEqual(refs)
    expect(store.finished).toHaveBeenCalledWith(
      trustDestination(env),
      new Date(now.getTime() - TRUST_SWEEP_DAYS * 86_400_000),
      new Date(now.getTime() - CHAT_IDLE_MS),
    )
  })

  it('queues the period again for another tenant', async () => {
    const { store } = fakeStore(refs)
    expect(await sweepConversations(store, env, now)).toBe(3)
    const other = { ...env, FACTORY_TRUST_TOKEN: 'loopscale_live_another_tenant_key' }
    expect(await sweepConversations(store, other, now)).toBe(3)
  })

  it('queues nothing with the trust layer off', async () => {
    const { store } = fakeStore(refs)
    expect(await sweepConversations(store, {}, now)).toBe(0)
    expect(store.finished).not.toHaveBeenCalled()
  })
})
