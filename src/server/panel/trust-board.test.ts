import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trustView } from './trust-board'

const TOKEN = 'loopscale_live_s3cr3tvalue0123456789'

let server: Server
let handler: (req: IncomingMessage, res: ServerResponse) => void
let env: Record<string, string>
let asked: string[]

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const service = (req: IncomingMessage, res: ServerResponse) => {
  if (req.url === '/v1/trust/policy-violations')
    return json(res, 200, {
      violations: [
        {
          id: 'v1',
          conversationId: 'loopfactory:pass:11',
          policy: 'pii',
          blocked: false,
          at: '2026-12-30T10:00:00Z',
        },
        { id: 'v2', conversationId: 'loopfactory:chat:c1', policy: 'jailbreak', blocked: true },
      ],
    })
  if (req.url === '/v1/trust/themes')
    return json(res, 200, { themes: [{ name: 'billing', count: 3 }] })
  if (req.url?.startsWith('/v1/trust/trends?')) {
    const signal = new URL(req.url, 'http://x').searchParams.get('signal')
    return json(res, 200, {
      signal,
      granularity: 'day',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-31T00:00:00.000Z',
      buckets: [
        signal === 'intent'
          ? { bucket: '2026-12-30T00:00:00.000Z', total: 4, byLabel: { ask: 4 } }
          : { bucket: '2026-12-30T00:00:00.000Z', total: 2, byLabel: { pii: 2 } },
      ],
    })
  }
  return json(res, 404, {})
}

beforeEach(async () => {
  asked = []
  handler = service
  server = createServer((req, res) => {
    asked.push(req.url ?? '')
    handler(req, res)
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
    FACTORY_TRUST_TOKEN: TOKEN,
  }
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>((ok) => server.close(() => ok()))
})

const OWNER = { id: 9, repository: 'o/r', issueNumber: 42 }
const tasksOf = vi.fn(
  async (ids: string[]) =>
    new Map(ids.filter((id) => id === 'loopfactory:pass:11').map((id) => [id, OWNER])),
)

describe('trustView (#1959)', () => {
  it('reads violations, themes and trends, and links a violation to the task its conversation names', async () => {
    const view = await trustView(tasksOf, env)
    expect(view.state).toBe('answered')
    expect(view.reason).toBeNull()
    expect(view.violations.map((v) => [v.id, v.task])).toEqual([
      ['v1', OWNER],
      ['v2', null],
    ])
    expect(view.themes).toEqual([{ name: 'billing', count: 3 }])
    expect(view.trends[0]).toMatchObject({
      period: '2026-12-30',
      sentiment: null,
      violations: 2,
      intents: { ask: 4 },
    })
    expect(tasksOf).toHaveBeenCalledWith(['loopfactory:pass:11', 'loopfactory:chat:c1'])
    expect(asked.map((url) => url.split('&')[0]).sort()).toEqual([
      '/v1/trust/policy-violations',
      '/v1/trust/themes',
      '/v1/trust/trends?signal=intent',
      '/v1/trust/trends?signal=policy-violations',
    ])
  })

  it('says unknown, with why, when the trust layer is down', async () => {
    handler = (_req, res) => json(res, 503, { error: 'UNAVAILABLE' })
    const view = await trustView(tasksOf, env)
    expect(view).toMatchObject({ state: 'unknown', violations: [], themes: [], trends: [] })
    expect(view.reason).toMatch(/answered 503/)
    expect(view.reason).not.toContain(TOKEN)
  })

  it('says unknown, with why, when nothing answers', async () => {
    const closed = { ...env, FACTORY_TRUST_BASE_URL: 'http://127.0.0.1:1/v1/trust' }
    const view = await trustView(tasksOf, closed)
    expect(view.state).toBe('unknown')
    expect(view.reason).toMatch(/was not answered/)
  })

  it('is off when the trust layer is not configured', async () => {
    expect(await trustView(tasksOf, {})).toEqual({
      state: 'off',
      reason: null,
      violations: [],
      themes: [],
      trends: [],
    })
  })
})
