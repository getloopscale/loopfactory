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
const SPEC = {
  name: 'loopfactory-x',
  spec: {
    kind: 'regex-match' as const,
    pattern: 'x_[a-z]{4}',
    action: 'modify' as const,
    replacement: '[loopfactory-x]',
  },
}
const ID = '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b'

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
      git_sha: 'dce7c7e',
      built_at: '2026-12-31T09:00:00Z',
      node: 'v24.0.0',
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
      validators: ['credential-mask', 'pii', 'shell', 'prohibited-content', 'jailbreak'].map(
        (id) => ({ name: id, id }),
      ),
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

  it('reads validators listed by name, a tenant one by its name with its id beside it (#2018)', async () => {
    handler = (_req, res) =>
      json(res, 200, {
        catalogVersion: 2,
        validators: ['pii', { name: 'shell' }, { id: ID, name: 'loopfactory-x' }],
      })
    expect(await readTrustValidators({ env })).toEqual({
      catalogVersion: 2,
      validators: [
        { name: 'pii', id: 'pii' },
        { name: 'shell', id: 'shell' },
        { name: 'loopfactory-x', id: ID },
      ],
    })
  })

  it('posts an enforcement event and counts the log per validator since a time (#2039)', async () => {
    const bodies: unknown[] = []
    const logged = (validatorName: string | null, createdAt: string) => ({
      tenantId: 't',
      direction: 'tool_input',
      decision: 'block',
      validatorName,
      category: 'loopfactory',
      redacted: '[block] x',
      createdAt,
    })
    handler = (req, res) => {
      if (req.method === 'POST') {
        let text = ''
        req.on('data', (chunk: Buffer) => (text += chunk.toString()))
        req.on('end', () => {
          bodies.push(JSON.parse(text))
          json(res, 201, { ok: true })
        })
        return
      }
      json(res, 200, {
        events: [
          logged('only_tools', '2026-12-31T08:00:00.000Z'),
          logged('redact_secrets', '2026-12-31T07:00:00.000Z'),
          logged(null, '2026-12-31T06:00:00.000Z'),
          logged('only_tools', '2026-12-30T12:00:00.000Z'),
          logged('only_tools', '2026-12-30T11:59:59.000Z'),
        ],
        has_more: false,
      })
    }
    const request = {
      decision: 'block',
      direction: 'tool_input',
      redacted: '[block] only_tools/run-1/t',
      validatorName: 'only_tools',
      category: 'loopfactory',
    } as const
    await postEnforcementEvent(request, { env })
    expect(bodies).toEqual([request])
    const since = new Date('2026-12-30T12:00:00.000Z')
    expect(await readEnforcementCounts(since, { env })).toEqual({
      only_tools: 2,
      redact_secrets: 1,
      unclassified: 1,
    })
    expect(asked.map((a) => `${a.method} ${a.url}`)).toEqual([
      'POST /v1/trust/enforcement-events',
      'GET /v1/trust/enforcement-events?limit=200',
    ])
  })

  it('reads a bare list of events, and refuses another shape', async () => {
    handler = (_req, res) =>
      json(res, 200, [{ validatorName: 'public_text', createdAt: '2026-12-31T00:00:00.000Z' }])
    expect(await readEnforcementCounts(new Date(0), { env })).toEqual({ public_text: 1 })
    handler = (_req, res) => json(res, 200, { events: [{ policy: 'public_text' }] })
    await expect(readEnforcementCounts(new Date(0), { env })).rejects.toBeInstanceOf(TrustUnreached)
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
    const bodies: unknown[] = []
    const answer: Handler = (req, res) => {
      if (req.url === '/v1/trust/validators:test') {
        return json(res, 200, {
          valid: true,
          result: { action: 'modify', modified: '[loopfactory-x]' },
        })
      }
      if (req.method === 'DELETE') {
        res.writeHead(204)
        return void res.end()
      }
      return json(res, 201, { id: ID, name: SPEC.name })
    }
    handler = (req, res) => {
      let text = ''
      req.on('data', (chunk: Buffer) => (text += chunk.toString()))
      req.on('end', () => {
        bodies.push(text ? (JSON.parse(text) as unknown) : undefined)
        answer(req, res)
      })
    }
    env.FACTORY_TRUST_DELETE_TOKEN = DELETE_TOKEN
    expect(await testTrustValidator(SPEC.spec, 'x_abcd', { env })).toBe(true)
    await createTrustValidator(SPEC, { env })
    await deleteTrustValidator(ID, { env })
    expect(asked).toEqual([
      { method: 'POST', url: '/v1/trust/validators:test', authorization: `Bearer ${TOKEN}` },
      { method: 'POST', url: '/v1/trust/validators', authorization: `Bearer ${TOKEN}` },
      {
        method: 'DELETE',
        url: `/v1/trust/validators/${ID}`,
        authorization: `Bearer ${DELETE_TOKEN}`,
      },
    ])
    // The bodies loopguardrails takes (#2018): the spec run on the sample as output, then `{name, spec}`.
    expect(bodies).toEqual([
      { spec: SPEC.spec, content: 'x_abcd', direction: 'output' },
      SPEC,
      undefined,
    ])
  })

  it("counts a test as matched only when the result is the spec's own action (#2018)", async () => {
    const answer = (body: unknown) => (handler = (_req, res) => json(res, 200, body))
    answer({ valid: true, result: { action: 'allow' } })
    expect(await testTrustValidator(SPEC.spec, 'nothing', { env })).toBe(false)
    answer({ valid: true })
    expect(await testTrustValidator(SPEC.spec, 'nothing', { env })).toBe(false)
    answer({ valid: true, result: { action: 'block', reason: 'matched' } })
    expect(await testTrustValidator(SPEC.spec, 'x_abcd', { env })).toBe(false)
    const blocking = { ...SPEC.spec, action: 'block' as const }
    expect(await testTrustValidator(blocking, 'x_abcd', { env })).toBe(true)
    answer({ matched: true })
    await expect(testTrustValidator(SPEC.spec, 'x_abcd', { env })).rejects.toBeInstanceOf(
      TrustUnreached,
    )
  })

  it('sends no DELETE without the delete key', async () => {
    const send = vi.fn()
    await expect(deleteTrustValidator(ID, { env, send })).rejects.toBeInstanceOf(
      TrustDeleteKeyMissing,
    )
    expect(send).not.toHaveBeenCalled()
  })

  it("reads the service's code from a refusal, and no error carries the delete key", async () => {
    env.FACTORY_TRUST_DELETE_TOKEN = DELETE_TOKEN
    handler = (_req, res) => json(res, 400, { error: { code: 'INVALID_SPEC', message: 'no' } })
    const invalid = await testTrustValidator(SPEC.spec, 'x', { env }).catch((e: unknown) => e)
    expect(invalid).toBeInstanceOf(TrustUnreached)
    expect(invalid).toMatchObject({ status: 400, code: 'INVALID_SPEC' })

    handler = (_req, res) => json(res, 422, { code: 'INVALID_SPEC' })
    expect(await createTrustValidator(SPEC, { env }).catch((e: unknown) => e)).toMatchObject({
      code: 'INVALID_SPEC',
    })

    handler = (req, res) => json(res, 403, { error: `bad key ${req.headers.authorization}` })
    const refused = await deleteTrustValidator(ID, { env }).catch((e: unknown) => e)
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
      if (req.url?.startsWith('/v1/trust/trends?')) {
        const signal = new URL(req.url, 'http://x').searchParams.get('signal')
        const buckets =
          signal === 'intent'
            ? [
                { bucket: '2026-12-29T00:00:00.000Z', total: 0, byLabel: {} },
                { bucket: '2026-12-30T00:00:00.000Z', total: 3, byLabel: { ask: 3 } },
              ]
            : [
                { bucket: '2026-12-29T00:00:00.000Z', total: 1, byLabel: { pii: 1 } },
                { bucket: '2026-12-30T00:00:00.000Z', total: 0, byLabel: {} },
              ]
        return json(res, 200, {
          signal,
          granularity: 'day',
          from: '2026-12-01T00:00:00.000Z',
          to: '2026-12-31T00:00:00.000Z',
          buckets,
        })
      }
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
    asked = []
    expect(await readTrustTrends({ env, now: new Date('2026-12-31T00:00:00.000Z') })).toEqual([
      { period: '2026-12-29', conversations: null, violations: 1, sentiment: null, intents: {} },
      {
        period: '2026-12-30',
        conversations: null,
        violations: 0,
        sentiment: null,
        intents: { ask: 3 },
      },
    ])
    // Every query parameter the document requires, once per signal (#2039).
    const window =
      'granularity=day&from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-31T00%3A00%3A00.000Z'
    expect(asked.map((a) => a.url).sort()).toEqual([
      `/v1/trust/trends?signal=intent&${window}`,
      `/v1/trust/trends?signal=policy-violations&${window}`,
    ])
  })

  it('answers TrustUnreached for a list in another shape (#1959)', async () => {
    handler = (_req, res) => json(res, 200, { nothing: true })
    await expect(readTrustThemes({ env })).rejects.toBeInstanceOf(TrustUnreached)
  })
})
