import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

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
/** The tenant's validators by name. A platform one has no UUID: the list gives it by `id` alone. */
let tenant: Map<string, { id?: string; pattern?: string; replacement?: string }>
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

/**
 * The spec loopguardrails takes (`packages/api/src/server/schemas.ts`), strict as it is: a `regex-match` with no `g`
 * or `y` flag, whose action is `block` or `modify`.
 */
const spec = z
  .object({
    kind: z.literal('regex-match'),
    pattern: z.string().min(1),
    flags: z
      .string()
      .regex(/^[^gy]*$/)
      .optional(),
    action: z.enum(['block', 'modify']),
    replacement: z.string().optional(),
  })
  .strict()
const testBody = z
  .object({
    spec,
    content: z.string().optional(),
    direction: z.enum(['input', 'output']).optional(),
  })
  .strict()
const createBody = z
  .object({ name: z.string().min(1), spec, category: z.string().optional() })
  .strict()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The id the stub gives the nth validator it creates: a UUID, never the name. */
const uuidOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
let created: number

/**
 * The trust layer behind the console edge, holding the tenant's validators and checking each key's scope. It
 * refuses any body of another shape with 422 `INVALID_BODY`, lists a tenant validator with both its UUID `id` and its
 * `name`, and deletes by UUID only, answering 404 to a name, as loopguardrails does (#2018).
 */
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
      validators: [...tenant].map(([name, { id }]) => (id ? { id, name } : { id: name })),
    })
  }
  if (method === 'POST' && url === '/v1/trust/validators:test') {
    const parsed = testBody.safeParse(body)
    if (!parsed.success) return json(res, 422, { code: 'INVALID_BODY', message: 'Required' })
    const { spec: tested, content } = parsed.data
    if (invalid !== undefined && tested.replacement === `[${invalid}]`) {
      return json(res, 400, { error: { code: 'INVALID_SPEC', message: 'lookaround' } })
    }
    if (content === undefined) return json(res, 200, { valid: true })
    const hit = new RegExp(tested.pattern, tested.flags).test(content)
    if (!hit) return json(res, 200, { valid: true, result: { action: 'allow' } })
    return json(res, 200, {
      valid: true,
      result:
        tested.action === 'block'
          ? { action: 'block', reason: 'matched' }
          : {
              action: 'modify',
              modified: content.replace(
                new RegExp(tested.pattern, tested.flags),
                tested.replacement ?? '[BLOCKED]',
              ),
            },
    })
  }
  if (method === 'POST' && url === '/v1/trust/validators') {
    const parsed = createBody.safeParse(body)
    if (!parsed.success) return json(res, 422, { code: 'INVALID_BODY', message: 'Required' })
    const { name, spec: made } = parsed.data
    if (tenant.has(name)) return json(res, 409, { code: 'CONFLICT' })
    const id = uuidOf(++created)
    tenant.set(name, { id, pattern: made.pattern, replacement: made.replacement })
    return json(res, 201, { id, name })
  }
  const deleted = /^\/v1\/trust\/validators\/([^/]+)$/.exec(url)
  if (isDelete && deleted) {
    const id = decodeURIComponent(deleted[1] ?? '')
    const entry = UUID.test(id) ? [...tenant].find(([, v]) => v.id === id) : undefined
    if (!entry) return json(res, 404, { code: 'NOT_FOUND' })
    tenant.delete(entry[0])
    res.writeHead(204)
    return void res.end()
  }
  return json(res, 404, { code: 'NOT_FOUND' })
}

/** The UUID the stub holds for a tenant validator, read before the sync deletes it. */
const RETIRED_ID = uuidOf(900 + FACTORY_VALIDATORS.length - 2)
const tenantIdOf = (name: string) => (name === RETIRED ? RETIRED_ID : tenant.get(name)?.id)

const changes = () => asked.filter((a) => a.method !== 'GET')
const sync = () => syncTrustValidators({ env, log: (line) => lines.push(line) })

beforeEach(async () => {
  asked = []
  lines = []
  invalid = undefined
  rateLimited = false
  created = 0
  // The tenant has the platform's validators (by id alone), all the factory's but the first two, one the file no
  // longer declares, and one of its own, each of these with a UUID beside its name.
  tenant = new Map([
    ...PLATFORM.map((name) => [name, {}] as const),
    ...[...FACTORY_VALIDATORS.slice(2).map((v) => v.name), RETIRED, FOREIGN].map(
      (name, n) => [name, { id: uuidOf(900 + n) }] as const,
    ),
  ])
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
      `DELETE /v1/trust/validators/${tenantIdOf(RETIRED)}`,
    ])
    // The test runs the spec on the sample as output; the create is `{name, spec}` alone, sent with the main key,
    // the replacement naming the validator; the delete went by the retired one's UUID, with the delete key.
    const createdSpec = {
      kind: 'regex-match',
      pattern: first?.pattern,
      action: 'modify',
      replacement: `[${first?.name}]`,
    }
    expect(changes()[0]?.body).toEqual({
      spec: createdSpec,
      content: first?.sample(),
      direction: 'output',
    })
    expect(changes()[1]?.body).toEqual({ name: first?.name, spec: createdSpec })
    expect(createdSpec.replacement).toBe('[loopfactory-machine-key]')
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

  it('changes nothing on a second run: the list is read by name, not by the UUID beside it', async () => {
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
