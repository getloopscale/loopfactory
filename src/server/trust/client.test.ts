import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  postEnforcementEvent,
  readEnforcementCounts,
  readTrustValidators,
  readTrustVersion,
  trustCall,
  TrustOff,
  TrustRateLimited,
  TrustUnreached,
} from './client'
import { TRUST_ROUTES } from './contract'

const TOKEN = 'loopscale_live_s3cr3tvalue0123456789'

type Handler = (req: IncomingMessage, res: ServerResponse) => void

let server: Server
let handler: Handler
let asked: { method?: string; url?: string; authorization?: string }[]
let env: Record<string, string>

const json = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

/** The service behind the console edge: `/v1/trust/*` reaches its `/v1/*`, answering as its own tests expect. */
const service: Handler = (req, res) => {
  if (req.url === '/v1/trust/version') {
    return json(res, 200, {
      name: 'loop-guardrails',
      version: 'develop-dce7c7e',
      gitSha: 'dce7c7e',
      builtAt: '2026-12-31T09:00:00Z',
    })
  }
  if (req.url === '/v1/trust/validators') {
    return json(res, 200, {
      catalogVersion: 1,
      validators: ['credential-mask', 'pii', 'shell', 'prohibited-content', 'jailbreak'].map(
        (id) => ({ id, description: `${id} validator` }),
      ),
    })
  }
  return json(res, 404, { error: 'NOT_FOUND' })
}

beforeEach(async () => {
  asked = []
  handler = service
  server = createServer((req, res) => {
    asked.push({ method: req.method, url: req.url, authorization: req.headers.authorization })
    handler(req, res)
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

describe('the trust client', () => {
  it('reads version and validators from a stub service through TRUST_ROUTES', async () => {
    expect(await readTrustVersion({ env })).toEqual({
      name: 'loop-guardrails',
      build: 'develop-dce7c7e',
      gitSha: 'dce7c7e',
      builtAt: '2026-12-31T09:00:00Z',
    })
    expect(await readTrustValidators({ env })).toEqual({
      catalogVersion: 1,
      validators: ['credential-mask', 'pii', 'shell', 'prohibited-content', 'jailbreak'],
    })
    expect(asked).toEqual([
      {
        method: TRUST_ROUTES.version.method,
        url: `/v1/trust${TRUST_ROUTES.version.path}`,
        authorization: `Bearer ${TOKEN}`,
      },
      {
        method: TRUST_ROUTES.validators.method,
        url: `/v1/trust${TRUST_ROUTES.validators.path}`,
        authorization: `Bearer ${TOKEN}`,
      },
    ])
  })

  it('reads validators listed by name', async () => {
    handler = (_req, res) =>
      json(res, 200, { catalogVersion: 2, validators: ['pii', { name: 'shell' }] })
    expect(await readTrustValidators({ env })).toEqual({
      catalogVersion: 2,
      validators: ['pii', 'shell'],
    })
  })

  it('posts an enforcement event and counts the log per policy', async () => {
    const bodies: unknown[] = []
    handler = (req, res) => {
      if (req.method === 'POST') {
        let text = ''
        req.on('data', (chunk: Buffer) => (text += chunk.toString()))
        req.on('end', () => {
          bodies.push(JSON.parse(text))
          json(res, 201, { stored: true })
        })
        return
      }
      json(res, 200, {
        events: [{ policy: 'only_tools' }, { policy: 'redact_secrets' }, { policy: 'only_tools' }],
      })
    }
    await postEnforcementEvent({ policy: 'only_tools' }, { env })
    expect(bodies).toEqual([{ policy: 'only_tools' }])
    const since = new Date('2026-12-30T12:00:00.000Z')
    expect(await readEnforcementCounts(since, { env })).toEqual({
      only_tools: 2,
      redact_secrets: 1,
    })
    expect(asked.map((a) => `${a.method} ${a.url}`)).toEqual([
      'POST /v1/trust/enforcement-events',
      'GET /v1/trust/enforcement-events?since=2026-12-30T12%3A00%3A00.000Z',
    ])
  })

  it('reads a bare list of events, and refuses another shape', async () => {
    handler = (_req, res) => json(res, 200, [{ policy: 'public_text' }])
    expect(await readEnforcementCounts(new Date(), { env })).toEqual({ public_text: 1 })
    handler = (_req, res) => json(res, 200, { count: 3 })
    await expect(readEnforcementCounts(new Date(), { env })).rejects.toBeInstanceOf(TrustUnreached)
  })

  it('sends nothing when trust is off', async () => {
    const send = vi.fn()
    await expect(trustCall(TRUST_ROUTES.version, { env: {}, send })).rejects.toBeInstanceOf(
      TrustOff,
    )
    expect(send).not.toHaveBeenCalled()
  })

  it('reads the console rate limit as a wait', async () => {
    handler = (_req, res) => json(res, 429, { error: 'RATE_LIMITED' }, { 'retry-after': '7' })
    const limited = await readTrustVersion({ env }).catch((e: unknown) => e)
    expect(limited).toBeInstanceOf(TrustRateLimited)
    expect(limited).toMatchObject({ status: 429, retryAfterMs: 7000 })

    handler = (_req, res) => json(res, 503, {}, { 'retry-after': '2' })
    expect(await readTrustVersion({ env }).catch((e: unknown) => e)).toMatchObject({
      name: 'TrustRateLimited',
      status: 503,
      retryAfterMs: 2000,
    })

    handler = (_req, res) => json(res, 503, {})
    const down = await readTrustVersion({ env }).catch((e: unknown) => e)
    expect(down).toBeInstanceOf(TrustUnreached)
    expect(down).toMatchObject({ status: 503 })
  })

  it('an error carries no console key', async () => {
    const errors: unknown[] = []
    // A service that echoes the key back in its refusal.
    handler = (req, res) => json(res, 401, { error: `bad key ${req.headers.authorization}` })
    errors.push(await readTrustVersion({ env }).catch((e: unknown) => e))
    // A service that answers in another shape.
    handler = (_req, res) => json(res, 200, { nothing: true })
    errors.push(await readTrustVersion({ env }).catch((e: unknown) => e))
    // A service that is down.
    const failing = vi.fn(async () => {
      throw new Error(`connect refused with ${TOKEN}`)
    })
    errors.push(await readTrustVersion({ env, send: failing as never }).catch((e: unknown) => e))

    expect(errors).toHaveLength(3)
    for (const error of errors) {
      expect(error).toBeInstanceOf(TrustUnreached)
      const seen = `${String(error)} ${(error as Error).stack ?? ''} ${JSON.stringify(error)}`
      expect(seen).not.toContain('loopscale_live_')
      expect(seen).not.toContain(TOKEN)
    }
    expect((errors[0] as TrustUnreached).status).toBe(401)
  })
})
