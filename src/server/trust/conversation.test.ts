import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { redactSecrets } from '../factory/transcript'

import { sendConversation, type TrustConversation } from './client'
import { TRUST_ROUTES } from './contract'
import {
  chatConversation,
  conversationIdOf,
  messageConversation,
  passConversation,
} from './conversation'

// A fake GitHub token, a fake console key and a bearer header, as an agent or the owner might paste them. Built when
// the test runs, so no credential-shaped literal sits in the source for a secret scanner to report.
const GITHUB_TOKEN = ['ghs', 'x'.repeat(36)].join('_')
const CONSOLE_KEY = ['loopscale', 'live', 'f'.repeat(20)].join('_')
const BEARER = ['authorization:', 'Bearer', 'abc.def'].join(' ')

let server: Server
let received: { method?: string; url?: string; body: unknown }[]
let env: Record<string, string>

beforeEach(async () => {
  received = []
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()))
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body: JSON.parse(raw || 'null') })
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ accepted: true }))
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
    FACTORY_TRUST_TOKEN: ['loopscale', 'live', 'k'.repeat(20)].join('_'),
  }
})

afterEach(async () => {
  await new Promise<void>((ok) => server.close(() => ok()))
})

const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 9, minute))

describe('the conversations sent to the trust layer', () => {
  it('turns a pass transcript into turns, leaving costs out', () => {
    const conversation = passConversation(41, 7, [
      { seq: 1, kind: 'message', tool: null, content: 'I will read the code.', at: at(0) },
      { seq: 2, kind: 'tool_use', tool: 'Bash', content: 'command: ls', at: at(1) },
      { seq: 3, kind: 'tool_result', tool: null, content: 'src', at: at(2) },
      { seq: 4, kind: 'cost', tool: null, content: '$0.0100', at: at(3) },
    ])
    expect(conversation).toEqual({
      conversationId: 'pass-41',
      source: 'agent_pass',
      taskId: 7,
      startedAt: at(0).toISOString(),
      endedAt: at(3).toISOString(),
      messages: [
        { role: 'assistant', content: 'I will read the code.', at: at(0).toISOString() },
        { role: 'assistant', content: 'Bash: command: ls', at: at(1).toISOString() },
        { role: 'tool', content: 'src', at: at(2).toISOString() },
      ],
    })
  })

  it('turns a message to a stopped agent and its answer into one conversation', () => {
    expect(
      messageConversation({
        id: 3,
        taskId: 9,
        text: 'Why did the tests fail?',
        answer: 'The fixture moved.',
        createdAt: at(0),
        answeredAt: at(5),
      }),
    ).toMatchObject({
      conversationId: 'task-message-3',
      source: 'task_conversation',
      taskId: 9,
      messages: [
        { role: 'user', content: 'Why did the tests fail?' },
        { role: 'assistant', content: 'The fixture moved.' },
      ],
    })
  })

  it("keeps only the words of a chat, never the system's prompt", () => {
    const conversation = chatConversation({ id: 'c1', createdAt: at(0), updatedAt: at(9) }, 0, [
      { role: 'system', parts: [{ type: 'text', text: 'You are the guide.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Show me the queue' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'tool-queue', input: {} },
          { type: 'text', text: 'Two runs.' },
        ],
      },
    ])
    expect(conversation.conversationId).toBe('chat-c1@3')
    expect(conversation.conversationId).toBe(
      conversationIdOf({ kind: 'chat', chatId: 'c1', from: 0, messages: 3 }),
    )
    expect(conversation.messages).toEqual([
      { role: 'user', content: 'Show me the queue', at: null },
      { role: 'assistant', content: 'Two runs.', at: null },
    ])
  })

  it('a fake token reaches the stub redacted', async () => {
    const leaky = `use ${GITHUB_TOKEN} and ${CONSOLE_KEY}, ${BEARER}`
    const conversations: TrustConversation[] = [
      chatConversation({ id: 'c2', createdAt: at(0), updatedAt: at(1) }, 0, [
        { role: 'user', parts: [{ type: 'text', text: leaky }] },
      ]),
      messageConversation({
        id: 4,
        taskId: 9,
        text: leaky,
        answer: leaky,
        createdAt: at(0),
        answeredAt: at(1),
      }),
      passConversation(5, 9, [
        { seq: 1, kind: 'tool_result', tool: null, content: leaky, at: at(0) },
      ]),
    ]
    for (const conversation of conversations) await sendConversation(conversation, { env })

    expect(received).toHaveLength(3)
    for (const request of received) {
      expect(request.method).toBe(TRUST_ROUTES.conversations.method)
      expect(request.url).toBe(`/v1/trust${TRUST_ROUTES.conversations.path}`)
      const seen = JSON.stringify(request.body)
      expect(seen).toContain('[redacted]')
      expect(seen).not.toContain(GITHUB_TOKEN)
      expect(seen).not.toContain(CONSOLE_KEY)
      expect(seen).not.toContain('abc.def')
      // The shape the service reads.
      expect(request.body).toMatchObject({
        conversationId: expect.any(String),
        source: expect.any(String),
        messages: expect.arrayContaining([
          expect.objectContaining({ role: expect.any(String), content: expect.any(String) }),
        ]),
      })
    }
  })

  it('sends a continued chat once more with only what was said since its last send', () => {
    const rows = [
      { role: 'user' as const, parts: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant' as const, parts: [{ type: 'text', text: 'first answer' }] },
      { role: 'user' as const, parts: [{ type: 'text', text: 'second question' }] },
      { role: 'assistant' as const, parts: [{ type: 'text', text: 'second answer' }] },
    ]
    const later = chatConversation({ id: 'c3', createdAt: at(0), updatedAt: at(9) }, 2, rows)
    expect(later.conversationId).toBe('chat-c3@4')
    expect(later.messages.map((m) => m.content)).toEqual(['second question', 'second answer'])
  })
})

// The fake credentials of these tests (#1959) are built at run time: no file of the trust layer's tests holds a
// literal a secret scanner reads as a credential (CWE-798).
describe('the trust tests', () => {
  it.each([
    'src/server/trust/conversation.test.ts',
    'src/server/trust/conversation.integration.test.ts',
    'src/server/trust/conversation-store.test.ts',
    'src/server/trust/client.test.ts',
    'src/server/panel/trust-board.test.ts',
  ])('%s holds no credential-shaped literal', (file) => {
    // Only the shapes of credentials: a header the tests name (`authorization: \`Bearer ${TOKEN}\``) holds none.
    const source = readFileSync(file, 'utf8').replace(/authorization/gi, 'header')
    expect(redactSecrets(source)).toBe(source)
  })
})
