import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sourceOf, trustBoard } from './trust-board'

// A fake console key, built at run time so the source holds no credential-shaped literal.
const TOKEN = ['loopscale', 'live', 'k'.repeat(20)].join('_')

let server: Server
let handler: (req: IncomingMessage, res: ServerResponse) => void
let env: Record<string, string>

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** The trust layer's findings for the workspace, as the stub answers them. */
const findings = (req: IncomingMessage, res: ServerResponse) => {
  if (req.url === '/v1/trust/policy-violations') {
    return json(res, 200, {
      violations: [
        { id: 'v1', conversationId: 'pass-41', policy: 'credential-mask', blocked: false },
        { id: 'v2', conversationId: 'task-message-3', policy: 'pii' },
        { id: 'v3', conversationId: 'chat-c1', policy: 'jailbreak' },
        { id: 'v4', conversationId: 'other', policy: 'shell', taskId: 5 },
      ],
    })
  }
  if (req.url === '/v1/trust/themes') return json(res, 200, { themes: [{ name: 'ci', count: 4 }] })
  if (req.url === '/v1/trust/trends') {
    return json(res, 200, { trends: [{ period: '2026-12-30', sentiment: 0.2, conversations: 9 }] })
  }
  return json(res, 404, {})
}

beforeEach(async () => {
  handler = findings
  server = createServer((req, res) => handler(req, res))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
    FACTORY_TRUST_TOKEN: TOKEN,
  }
})

afterEach(async () => {
  await new Promise<void>((ok) => server.close(() => ok()))
})

describe('the Trust board', () => {
  it('reads violations, themes and trends, and links each violation to the task its conversation names', async () => {
    const tasksOf = vi.fn(
      async () =>
        new Map([
          ['pass-41', 7],
          ['task-message-3', 9],
        ]),
    )
    const board = await trustBoard(tasksOf, { env })
    expect(board.state).toBe('answered')
    expect(board.reason).toBeNull()
    expect(board.violations.map((v) => [v.id, v.taskId])).toEqual([
      ['v1', 7],
      ['v2', 9],
      ['v3', null],
      ['v4', 5],
    ])
    expect(tasksOf).toHaveBeenCalledWith(['pass-41', 'task-message-3', 'chat-c1'])
    expect(board.themes).toEqual([{ name: 'ci', count: 4 }])
    expect(board.trends).toEqual([
      { period: '2026-12-30', sentiment: 0.2, conversations: 9, violations: null },
    ])
  })

  it('is unknown, with why and no key, when the trust layer is down', async () => {
    handler = (_req, res) => json(res, 503, { error: `down ${TOKEN}` })
    const board = await trustBoard(async () => new Map(), { env })
    expect(board).toMatchObject({ state: 'unknown', violations: [], themes: [], trends: [] })
    expect(board.reason).toMatch(/answered 503/)
    expect(board.reason).not.toContain(TOKEN)
  })

  it('is off when the factory sends nothing to the trust layer', async () => {
    const send = vi.fn()
    expect(await trustBoard(async () => new Map(), { env: {}, send })).toEqual({
      state: 'off',
      reason: null,
      violations: [],
      themes: [],
      trends: [],
    })
    expect(send).not.toHaveBeenCalled()
  })

  it('reads the source a conversation id names', () => {
    expect(sourceOf('pass-12')).toEqual({ kind: 'pass', id: 12 })
    expect(sourceOf('task-message-3')).toEqual({ kind: 'message', id: 3 })
    expect(sourceOf('chat-c1')).toBeUndefined()
    expect(sourceOf(null)).toBeUndefined()
  })
})
