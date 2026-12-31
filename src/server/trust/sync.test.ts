import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TrustRateLimited } from './client'
import {
  oncePerProcess,
  syncTrustValidators,
  TrustValidatorMissesSample,
  TrustValidatorRefused,
} from './sync'
import { FACTORY_VALIDATORS } from './validators'

const TOKEN = 'loopscale_live_main0123456789abcdef'
const DELETE_TOKEN = 'loopscale_live_delete0123456789abcdef'

const PLATFORM = ['credential-mask', 'pii', 'shell', 'prohibited-content', 'jailbreak']
/** A validator the tenant created itself, with no factory prefix. */
const FOREIGN = 'acme-internal-key'
/** A validator the factory created once and the file no longer declares. */
const RETIRED = 'loopfactory-retired-key'

type Asked = { method: string; url: string; authorization?: string; body?: unknown }

let server: Server
let asked: Asked[]
let tenant: Map<string, { pattern?: string }>
/** A name the stub refuses with INVALID_SPEC, at `POST validators:test`. */
let invalid: string | undefined
let rateLimited: boolean
let env: Record<string, string>
let lines: string[]

const json = (res: ServerResponse, status: number, body?: unknown, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(body === undefined ? '' : JSON.stringify(body))
}

const read = (req: IncomingMessage): Promise<unknown> =>
  new Promise((ok) => {
    let text = ''
    req.on('data', (chunk: Buffer) => (text += chunk.toString()))
    req.on('end', () => ok(text ? JSON.parse(text) : undefined))
  })

/** The trust layer behind the console edge, holding the tenant's validators and checking each key's scope. */
async function service(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await read(req)
  const method = req.method ?? ''
  const url = req.url ?? ''
  const authorization = req.headers.authorization
  asked.push({ method, url, authorization, body })
  if (rateLimited) return json(res, 429, { error: 'RATE_LIMITED' }, { 'retry-after': '5' })
  const isDelete = method === 'DELETE'
  if (authorization !== `Bearer ${isDelete ? DELETE_TOKEN : TOKEN}`) {
    return json(res, 403, { error: { code: 'FORBIDDEN' } })
  }
  if (method === 'GET' && url === '/v1/trust/validators') {
    return json(res, 200, {
      catalogVersion: 3,
      validators: [...tenant.keys()].map((id) => ({ id })),
    })
  }
  if (method === 'POST' && url === '/v1/trust/validators:test') {
    const { validator, sample } = body as {
      validator: { name: string; pattern: string }
      sample: string
    }
    if (validator.name === invalid) {
      return json(res, 400, { error: { code: 'INVALID_SPEC', message: 'lookaround' } })
    }
    return json(res, 200, { matched: new RegExp(validator.pattern).test(sample) })
  }
  if (method === 'POST' && url === '/v1/trust/validators') {
    const spec = body as { name: string; pattern: string }
    if (tenant.has(spec.name)) return json(res, 409, { code: 'ALREADY_EXISTS' })
    tenant.set(spec.name, { pattern: spec.pattern })
    return json(res, 201, { id: spec.name })
  }
  const deleted = /^\/v1\/trust\/validators\/([^/]+)$/.exec(url)
  if (isDelete && deleted) {
    const name = decodeURIComponent(deleted[1] ?? '')
    if (!tenant.delete(name)) return json(res, 404, { code: 'NOT_FOUND' })
    res.writeHead(204)
    return void res.end()
  }
  return json(res, 404, { code: 'NOT_FOUND' })
}

const changes = () => asked.filter((a) => a.method !== 'GET')
const sync = () => syncTrustValidators({ env, log: (line) => lines.push(line) })

beforeEach(async () => {
  asked = []
  lines = []
  invalid = undefined
  rateLimited = false
  // The tenant has the platform's validators, all the factory's but the first two, one the file no longer
  // declares, and one of its own.
  tenant = new Map(
    [...PLATFORM, ...FACTORY_VALIDATORS.slice(2).map((v) => v.name), RETIRED, FOREIGN].map(
      (name) => [name, {}],
    ),
  )
  server = createServer((req, res) => void service(req, res))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
    FACTORY_TRUST_TOKEN: TOKEN,
    FACTORY_TRUST_DELETE_TOKEN: DELETE_TOKEN,
  }
})

afterEach(async () => {
  await new Promise<void>((ok) => server.close(() => ok()))
})

describe('syncTrustValidators', () => {
  it('creates two missing, deletes one removed, leaves a foreign one alone', async () => {
    const [first, second] = FACTORY_VALIDATORS
    const result = await sync()

    expect(result).toEqual({
      created: [first?.name, second?.name],
      deleted: [RETIRED],
      notDeleted: [],
    })
    expect(changes().map((a) => `${a.method} ${a.url}`)).toEqual([
      'POST /v1/trust/validators:test',
      'POST /v1/trust/validators',
      'POST /v1/trust/validators:test',
      'POST /v1/trust/validators',
      `DELETE /v1/trust/validators/${RETIRED}`,
    ])
    // Each create is the spec alone, sent with the main key; the delete went with the delete key.
    expect(changes()[1]?.body).toEqual({
      name: first?.name,
      kind: first?.kind,
      pattern: first?.pattern,
      action: first?.action,
    })
    expect(changes()[4]?.authorization).toBe(`Bearer ${DELETE_TOKEN}`)

    expect([...tenant.keys()].sort()).toEqual(
      [...PLATFORM, ...FACTORY_VALIDATORS.map((v) => v.name), FOREIGN].sort(),
    )
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { event: 'trust_validator_created', name: first?.name },
      { event: 'trust_validator_created', name: second?.name },
      { event: 'trust_validator_deleted', name: RETIRED },
    ])
    // No sample reaches the log.
    for (const validator of FACTORY_VALIDATORS) {
      expect(lines.join('\n')).not.toContain(validator.sample())
    }
  })

  it('changes nothing on a second run', async () => {
    await sync()
    asked = []
    lines = []
    expect(await sync()).toEqual({ created: [], deleted: [], notDeleted: [] })
    expect(changes()).toEqual([])
    expect(lines).toEqual([])
  })

  it('creates and never deletes without the delete key, and says so', async () => {
    delete env.FACTORY_TRUST_DELETE_TOKEN
    const result = await sync()
    expect(result?.created).toHaveLength(2)
    expect(result?.deleted).toEqual([])
    expect(result?.notDeleted).toEqual([RETIRED])
    expect(changes().some((a) => a.method === 'DELETE')).toBe(false)
    expect(tenant.has(RETIRED)).toBe(true)
    const skipped = JSON.parse(lines.at(-1) ?? '{}') as { event: string; reason: string }
    expect(skipped.event).toBe('trust_validator_delete_skipped')
    expect(skipped.reason).toContain('FACTORY_TRUST_DELETE_TOKEN')
  })

  it('stops on INVALID_SPEC naming the validator and the code', async () => {
    const [first] = FACTORY_VALIDATORS
    invalid = first?.name
    const error = await sync().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TrustValidatorRefused)
    expect(error).toMatchObject({ validator: first?.name, code: 'INVALID_SPEC' })
    expect(String(error)).toContain(first?.name)
    expect(String(error)).toContain('INVALID_SPEC')
    // Nothing after the refusal was sent.
    expect(changes().map((a) => `${a.method} ${a.url}`)).toEqual(['POST /v1/trust/validators:test'])
  })

  it('does not create a validator whose pattern misses its sample', async () => {
    const [first] = FACTORY_VALIDATORS
    if (!first) throw new Error('no validator declared')
    const broken = { ...first, sample: () => 'nothing secret here' }
    const error = await syncTrustValidators({ env, declared: [broken], log: () => {} }).catch(
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(TrustValidatorMissesSample)
    expect(changes().filter((a) => a.url === '/v1/trust/validators')).toEqual([])
  })

  it('sends nothing when the trust layer is off', async () => {
    const send = vi.fn()
    expect(await syncTrustValidators({ env: {}, send })).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('oncePerProcess', () => {
  it('runs until one sync succeeds, then never again', async () => {
    rateLimited = true
    const once = oncePerProcess(sync)
    await expect(once()).rejects.toBeInstanceOf(TrustRateLimited)
    rateLimited = false
    expect(await once()).toBe(true)
    asked = []
    expect(await once()).toBe(false)
    expect(asked).toEqual([])
  })
})
