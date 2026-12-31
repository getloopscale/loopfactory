import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  postEnforcementEvent,
  readEnforcementCounts,
  createTrustValidator,
  deleteTrustValidator,
  readTrustThemes,
  readTrustTrends,
  readTrustValidators,
  readTrustVersion,
  readTrustViolations,
  trustCall,
  TrustOff,
  TrustRateLimited,
  TrustUnreached,
  testTrustValidator,
} from './client'
import { TRUST_ROUTES, TrustDeleteKeyMissing } from './contract'

const TOKEN = 'loopscale_live_s3cr3tvalue0123456789'
const DELETE_TOKEN = 'loopscale_live_d3l3t3value0123456789'
const SPEC = { name: 'loopfactory-x', kind: 'regex', pattern: 'x_[a-z]{4}', action: 'mask' }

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

  it('tests, creates and deletes a validator, the delete with the delete key (#1958)', async () => {
    handler = (req, res) => {
      if (req.url === '/v1/trust/validators:test') return json(res, 200, { matches: [{ at: 0 }] })
      if (req.method === 'DELETE') {
        res.writeHead(204)
        return void res.end()
      }
      return json(res, 201, { id: SPEC.name })
    }
    env.FACTORY_TRUST_DELETE_TOKEN = DELETE_TOKEN
    expect(await testTrustValidator(SPEC, 'x_abcd', { env })).toBe(true)
    await createTrustValidator(SPEC, { env })
    await deleteTrustValidator(SPEC.name, { env })
    expect(asked).toEqual([
      { method: 'POST', url: '/v1/trust/validators:test', authorization: `Bearer ${TOKEN}` },
      { method: 'POST', url: '/v1/trust/validators', authorization: `Bearer ${TOKEN}` },
      {
        method: 'DELETE',
        url: '/v1/trust/validators/loopfactory-x',
        authorization: `Bearer ${DELETE_TOKEN}`,
      },
    ])
  })

  it('reads a test that did not match', async () => {
    handler = (_req, res) => json(res, 200, { matched: false })
    expect(await testTrustValidator(SPEC, 'nothing', { env })).toBe(false)
  })

  it('sends no DELETE without the delete key', async () => {
    const send = vi.fn()
    await expect(deleteTrustValidator(SPEC.name, { env, send })).rejects.toBeInstanceOf(
      TrustDeleteKeyMissing,
    )
    expect(send).not.toHaveBeenCalled()
  })

  it("reads the service's code from a refusal, and no error carries the delete key", async () => {
    env.FACTORY_TRUST_DELETE_TOKEN = DELETE_TOKEN
    handler = (_req, res) => json(res, 400, { error: { code: 'INVALID_SPEC', message: 'no' } })
    const invalid = await testTrustValidator(SPEC, 'x', { env }).catch((e: unknown) => e)
    expect(invalid).toBeInstanceOf(TrustUnreached)
    expect(invalid).toMatchObject({ status: 400, code: 'INVALID_SPEC' })

    handler = (_req, res) => json(res, 422, { code: 'INVALID_SPEC' })
    expect(await createTrustValidator(SPEC, { env }).catch((e: unknown) => e)).toMatchObject({
      code: 'INVALID_SPEC',
    })

    handler = (req, res) => json(res, 403, { error: `bad key ${req.headers.authorization}` })
    const refused = await deleteTrustValidator(SPEC.name, { env }).catch((e: unknown) => e)
    expect(refused).toMatchObject({ status: 403, code: undefined })
    expect(String(refused)).not.toContain(DELETE_TOKEN)
  })

  it('reads policy violations, themes and trends, bare or under their field (#1959)', async () => {
    handler = (req, res) => {
      if (req.url === '/v1/trust/policy-violations')
        return json(res, 200, {
          violations: [
            {
              id: 7,
              conversation_id: 'loopfactory:pass:3',
              validator: 'pii',
              blocked: false,
              createdAt: '2026-12-30T00:00:00Z',
            },
          ],
        })
      if (req.url === '/v1/trust/themes')
        return json(res, 200, [{ label: 'billing', conversations: 4 }])
      if (req.url === '/v1/trust/trends')
        return json(res, 200, {
          trends: [{ periodStart: '2026-12-30', sentiment: 0.2, intents: { ask: 3 } }],
        })
      return json(res, 404, {})
    }
    expect(await readTrustViolations({ env })).toEqual([
      {
        id: '7',
        conversationId: 'loopfactory:pass:3',
        policy: 'pii',
        severity: null,
        blocked: false,
        at: '2026-12-30T00:00:00Z',
      },
    ])
    expect(await readTrustThemes({ env })).toEqual([{ name: 'billing', count: 4 }])
    expect(await readTrustTrends({ env })).toEqual([
      {
        period: '2026-12-30',
        conversations: null,
        violations: null,
        sentiment: 0.2,
        intents: { ask: 3 },
      },
    ])
  })

  it('answers TrustUnreached for a list in another shape (#1959)', async () => {
    handler = (_req, res) => json(res, 200, { nothing: true })
    await expect(readTrustThemes({ env })).rejects.toBeInstanceOf(TrustUnreached)
  })
})
