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

/**
 * The body of `POST conversations` as the trust layer's published document declares it, by the issue's reading of it
 * (#1961): strict, requiring `source`, `externalId`, `startedAt` and `messages`, each message strict too and
 * `{ role: 'user' | 'agent', content, seq, metadata? }`. What is wrong with a body, empty when nothing.
 */
function conversationBodyProblems(body: unknown): string[] {
  const problems: string[] = []
  const strict = (value: unknown, where: string, required: string[], optional: string[] = []) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      problems.push(`${where} is not an object`)
      return {} as Record<string, unknown>
    }
    const object = value as Record<string, unknown>
    for (const key of required) if (!(key in object)) problems.push(`${where} lacks ${key}`)
    for (const key of Object.keys(object)) {
      if (![...required, ...optional].includes(key)) problems.push(`${where} has ${key}`)
    }
    return object
  }
  const top = strict(body, 'the body', ['source', 'externalId', 'startedAt', 'messages'])
  for (const key of ['source', 'externalId', 'startedAt'] as const) {
    if (key in top && (typeof top[key] !== 'string' || !top[key]))
      problems.push(`${key} is not a string`)
  }
  if (!Array.isArray(top.messages) || top.messages.length === 0) problems.push('messages is empty')
  else {
    top.messages.forEach((m: unknown, i) => {
      const where = `message ${i}`
      const message = strict(m, where, ['role', 'content', 'seq'], ['metadata'])
      if (message.role !== 'user' && message.role !== 'agent')
        problems.push(`${where} role ${String(message.role)}`)
      if (typeof message.content !== 'string') problems.push(`${where} content is not a string`)
      if (!Number.isInteger(message.seq)) problems.push(`${where} seq is not an integer`)
      if ('metadata' in message && (typeof message.metadata !== 'object' || !message.metadata)) {
        problems.push(`${where} metadata is not an object`)
      }
    })
  }
  return problems
}

describe('the body of POST conversations (#1961)', () => {
  const chat = () =>
    chatConversation({ id: 'c1', createdAt: at(0), updatedAt: at(5) }, [
      { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
    ])
  const message = () =>
    messageConversation(
      { id: 3, text: 'why?', answer: 'tests', mode: 'ask', createdAt: at(0), answeredAt: at(2) },
      OWNER,
    )
  const pass = () =>
    passConversation({ id: 11, role: 'builder', at: at(9) }, OWNER, [
      { seq: 1, kind: 'message', tool: null, content: 'reading', at: at(1) },
      { seq: 2, kind: 'tool_use', tool: 'Bash', content: 'ls', at: at(2) },
      { seq: 3, kind: 'tool_result', tool: 'Bash', content: 'src', at: at(3) },
    ])

  it.each([
    ['a chat', chat],
    ['an exchange with a stopped agent', message],
    ["a pass's transcript", pass],
  ])('%s is a body the document accepts', (_, build) => {
    expect(conversationBodyProblems(JSON.parse(JSON.stringify(build())))).toEqual([])
  })

  it('the check refuses the body the factory sent before, which production answered 422', () => {
    expect(
      conversationBodyProblems({
        id: 'loopfactory:chat:c1',
        channel: 'assistant',
        startedAt: at(0).toISOString(),
        endedAt: at(5).toISOString(),
        metadata: { source: 'chat' },
        messages: [{ role: 'assistant', content: 'hello' }],
      }),
    ).toEqual([
      'the body lacks source',
      'the body lacks externalId',
      'the body has id',
      'the body has channel',
      'the body has endedAt',
      'the body has metadata',
      'message 0 lacks seq',
      'message 0 role assistant',
      'message 0 seq is not an integer',
    ])
  })
})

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
      source: 'loopfactory',
      externalId: 'loopfactory:chat:c1',
      startedAt: at(0).toISOString(),
      messages: [
        {
          role: 'user',
          content: 'how many tasks failed?',
          seq: 1,
          metadata: { channel: 'assistant', endedAt: at(5).toISOString() },
        },
        { role: 'agent', content: 'Two.', seq: 2 },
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
      source: 'loopfactory',
      externalId: 'loopfactory:message:3',
      startedAt: at(0).toISOString(),
      messages: [
        {
          role: 'user',
          content: 'why did it stop?',
          seq: 1,
          metadata: {
            channel: 'agent-message',
            endedAt: at(2).toISOString(),
            mode: 'ask',
            taskId: 9,
            repository: 'o/r',
            issue: 42,
            at: at(0).toISOString(),
          },
        },
        {
          role: 'agent',
          content: 'the tests failed',
          seq: 2,
          metadata: { at: at(2).toISOString() },
        },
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
      source: 'loopfactory',
      externalId: 'loopfactory:pass:11',
      startedAt: at(1).toISOString(),
    })
    expect(conversation?.messages[0]?.metadata).toMatchObject({
      channel: 'agent-pass',
      endedAt: at(9).toISOString(),
      role: 'builder',
      runId: 11,
      taskId: 9,
      issue: 42,
    })
    expect(conversation?.messages.map((m) => [m.seq, m.role, m.content, m.metadata?.kind])).toEqual(
      [
        [1, 'agent', 'reading the code', undefined],
        [2, 'agent', 'Bash: ls', 'tool'],
        [3, 'agent', 'src', 'tool'],
      ],
    )
  })

  it('keeps source and externalId, the key a re-send updates, the same for the same conversation', () => {
    const row = { id: 'c1', createdAt: at(0), updatedAt: at(5) }
    const first = chatConversation(row, [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }])!
    const later = chatConversation({ ...row, updatedAt: at(40) }, [
      { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
    ])!
    expect([later.source, later.externalId]).toEqual([first.source, first.externalId])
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
      expect(conversationBodyProblems(JSON.parse(body))).toEqual([])
    }
    expect(JSON.parse(bodies[0]!)).toMatchObject({
      messages: [
        { role: 'user', content: 'my token is [redacted], keep it', seq: 1 },
        { role: 'agent', seq: 2 },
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
