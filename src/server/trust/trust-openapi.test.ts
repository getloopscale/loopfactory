import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  RECORDED_TRUST,
  RECORDED_TRUST_FILE,
  serviceRoutePath,
  TRUST_ROUTES,
  type TrustRoute,
} from './contract'
import { ENFORCEMENT_POLICIES, enforcementEvent, enforcementRequest } from './enforcement'

/**
 * The trust layer's `openapi.json` as production serves it to the factory's console key at
 * `GET /v1/trust/openapi.json` (loop-guardrails `develop-7f4328a`, recorded unedited in 8e6c3337, #2039). Every entry
 * of `TRUST_ROUTES` is checked against it; a new call goes into `TRUST_ROUTES`, and this test fails until the recorded
 * document has it. Reading the file is unconditional: without it the suite fails.
 */
const path = join(__dirname, '../../test/recorded', RECORDED_TRUST_FILE)
const bytes = readFileSync(path)
const document = JSON.parse(bytes.toString('utf8')) as {
  info: { version: string }
  paths: Record<string, Record<string, Operation>>
  components: { schemas: Record<string, Schema> }
}

/** The SHA-256 of the file as it was served: an edit of the recording is a new recording, not a fix. */
const RECORDED_SHA256 = 'f1c9eef2887bb2f551c9b327a1a88e21d5306c1be59027aaab87c7a890c7dc8c'

type Schema = {
  $ref?: string
  type?: string | string[]
  const?: unknown
  enum?: unknown[]
  minLength?: number
  maxLength?: number
  required?: string[]
  additionalProperties?: boolean | Schema
  properties?: Record<string, Schema>
  items?: Schema
  oneOf?: Schema[]
}

type Operation = {
  security?: Record<string, string[]>[]
  'x-required-scope'?: string
  parameters?: { name: string; in: string; required?: boolean }[]
  requestBody?: { content: { 'application/json': { schema: Schema } } }
  responses: Record<string, { content?: { 'application/json'?: { schema: Schema } } }>
}

const resolve = (schema: Schema): Schema =>
  schema.$ref
    ? resolve(document.components.schemas[schema.$ref.replace('#/components/schemas/', '')]!)
    : schema

const component = (name: string): Schema => resolve({ $ref: `#/components/schemas/${name}` })

/** The properties any branch of a schema may have: a `oneOf` answer (allow or modify) is read branch by branch. */
const propertiesOf = (schema: Schema): string[] =>
  schema.oneOf
    ? [...new Set(schema.oneOf.flatMap((branch) => propertiesOf(resolve(branch))))]
    : Object.keys(schema.properties ?? {})

const operationOf = (route: TrustRoute): Operation =>
  document.paths[serviceRoutePath(route.path)]![route.method.toLowerCase()]!

/** Whether a value is what a schema declares, for the keywords the trust document uses in a request body. */
function problems(value: unknown, schema: Schema, at = '$'): string[] {
  const s = resolve(schema)
  const found: string[] = []
  if (s.enum && !s.enum.includes(value)) found.push(`${at} is not one of ${s.enum.join(', ')}`)
  if (s.const !== undefined && value !== s.const) found.push(`${at} is not ${String(s.const)}`)
  if (s.type === 'string') {
    if (typeof value !== 'string') return [...found, `${at} is not a string`]
    if (s.minLength !== undefined && value.length < s.minLength) found.push(`${at} is too short`)
    if (s.maxLength !== undefined && value.length > s.maxLength) found.push(`${at} is too long`)
  }
  if (s.type === 'object') {
    if (typeof value !== 'object' || value === null) return [...found, `${at} is not an object`]
    const record = value as Record<string, unknown>
    for (const key of s.required ?? []) if (!(key in record)) found.push(`${at}.${key} is missing`)
    for (const [key, inner] of Object.entries(record)) {
      const declared = s.properties?.[key]
      if (declared) found.push(...problems(inner, declared, `${at}.${key}`))
      else if (s.additionalProperties === false) found.push(`${at}.${key} is not declared`)
    }
  }
  return found
}

const routes = Object.entries(TRUST_ROUTES) as [string, TrustRoute][]

it('reads the recording of the build RECORDED_TRUST names, unedited', () => {
  expect(RECORDED_TRUST_FILE).toBe(`trust-${RECORDED_TRUST.gitSha}-openapi.json`)
  expect(existsSync(path)).toBe(true)
  expect(document.info.version).toBe(RECORDED_TRUST.version)
  expect(RECORDED_TRUST.version).toMatch(new RegExp(`^develop-${RECORDED_TRUST.gitSha}[0-9a-f]*$`))
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(RECORDED_SHA256)
})

describe("every route the factory calls is in the trust layer's recorded OpenAPI document (#2039)", () => {
  it.each(routes)('%s: its method and path', (_, route) => {
    const operations = document.paths[serviceRoutePath(route.path)]
    expect(operations, `${route.path} is not a path of the trust layer`).toBeDefined()
    expect(operations![route.method.toLowerCase()], `${route.method} ${route.path}`).toBeDefined()
  })

  it.each(routes)('%s: the scope it declares is the one the operation needs', (_, route) => {
    const operation = operationOf(route)
    if (route.scope === null) {
      expect(operation.security).toEqual([])
      expect(operation['x-required-scope']).toBeUndefined()
      return
    }
    expect(operation['x-required-scope']).toBe(route.scope)
    expect(operation.security).toEqual([{ bearerAuth: [route.scope] }])
  })

  it.each(routes)('%s: its path and query parameters are documented', (_, route) => {
    const parameters = operationOf(route).parameters ?? []
    const inPath = [...route.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)
    const documentedPath = parameters.filter((p) => p.in === 'path').map((p) => p.name)
    expect(inPath.sort()).toEqual(documentedPath.sort())
    const query = parameters.filter((p) => p.in === 'query')
    const sent = route.query ?? []
    expect(sent.filter((name) => !query.some((p) => p.name === name))).toEqual([])
    const required = query.filter((p) => p.required).map((p) => p.name)
    expect(required.filter((name) => !sent.includes(name))).toEqual([])
  })

  it.each(routes)('%s: it sends only fields the body takes, and every required one', (_, route) => {
    const body = operationOf(route).requestBody
    if (!route.sends) {
      expect(
        body,
        `${route.path} documents a request body the factory does not send`,
      ).toBeUndefined()
      return
    }
    expect(body, `${route.path} documents no request body`).toBeDefined()
    const schema = resolve(body!.content['application/json'].schema)
    const documented = propertiesOf(schema)
    expect(route.sends.filter((field) => !documented.includes(field))).toEqual([])
    expect((schema.required ?? []).filter((field) => !route.sends!.includes(field))).toEqual([])
  })

  it.each(routes)('%s: it reads only fields the answer has', (_, route) => {
    const statuses = Object.keys(operationOf(route).responses).filter(
      (status) => /^2\d\d$/.test(status) || route.refusals?.includes(Number(status)),
    )
    expect(statuses.length).toBeGreaterThan(0)
    for (const refusal of route.refusals ?? []) expect(statuses).toContain(String(refusal))
    const documented = statuses.flatMap((status) => {
      const schema = operationOf(route).responses[status]!.content?.['application/json']?.schema
      return schema ? propertiesOf(resolve(schema)) : []
    })
    expect((route.reads ?? []).filter((field) => !documented.includes(field))).toEqual([])
  })
})

describe('what the factory sends and reads, against the recorded schemas (#2039)', () => {
  it.each(Object.keys(ENFORCEMENT_POLICIES) as (keyof typeof ENFORCEMENT_POLICIES)[])(
    'an enforcement event of %s is an EnforcementEventRequest',
    (policy) => {
      const request = enforcementRequest(
        enforcementEvent(policy, { taskId: 12 }, `12/${'k'.repeat(200)}`, new Date(0)),
      )
      expect(problems(request, component('EnforcementEventRequest'))).toEqual([])
      expect(Object.keys(request).sort()).toEqual([...TRUST_ROUTES.enforcementEvents.sends].sort())
    },
  )

  it("the doctor reads each logged event's validatorName and createdAt", () => {
    const item = resolve(component('EnforcementEvents').properties!.events!.items!)
    expect(item.required).toEqual(expect.arrayContaining(['validatorName', 'createdAt']))
    const limit = operationOf(TRUST_ROUTES.enforcementEventLog).parameters!.find(
      (p) => p.name === 'limit',
    ) as unknown as { schema: { maximum: number } }
    expect(limit.schema.maximum).toBe(200)
  })

  it("the guard's modify answers modified, and its 422 may be POLICY_BLOCKED", () => {
    const guard = operationOf(TRUST_ROUTES.guard)
    const decision = resolve(guard.responses['200']!.content!['application/json']!.schema)
    const modify = decision
      .oneOf!.map(resolve)
      .find((b) => b.properties?.action?.const === 'modify')
    expect(modify?.required).toEqual(['action', 'modified'])
    const refusal = resolve(guard.responses['422']!.content!['application/json']!.schema)
    const blocked = refusal
      .oneOf!.map(resolve)
      .find((b) => b.properties?.code?.const === 'POLICY_BLOCKED')
    expect(Object.keys(blocked!.properties!).sort()).toEqual(['code', 'policy', 'reason'])
  })

  it('trends are asked per day for the signals the panel reads, and answer buckets', () => {
    const parameters = operationOf(TRUST_ROUTES.trends).parameters as unknown as {
      name: string
      schema: { enum?: string[] }
    }[]
    const enumOf = (name: string) => parameters.find((p) => p.name === name)!.schema.enum
    expect(enumOf('signal')).toEqual(expect.arrayContaining(['policy-violations', 'intent']))
    expect(enumOf('granularity')).toContain('day')
    const bucket = resolve(component('TrendSeries').properties!.buckets!.items!)
    expect(Object.keys(bucket.properties!).sort()).toEqual(['bucket', 'byLabel', 'total'])
  })

  it('the guard and a validator test take output as their direction', () => {
    for (const name of ['GuardRequest', 'ValidatorTestRequest']) {
      expect(component(name).properties!.direction!.enum).toContain('output')
    }
  })
})
