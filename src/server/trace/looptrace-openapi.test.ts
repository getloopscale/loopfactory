import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  engineRoutePath,
  RECORDED_LOOPTRACE,
  RECORDED_OPENAPI_FILE,
  TRACE_ROUTES,
  type TraceRoute,
} from './contract'
import { calibrationAsk } from '../scoring/looptrace-calibration'
import { scorerOf } from '../scoring/scorers'
import {
  calibrationAnswerSchema,
  evaluationAnswerSchema,
  evaluatorAnswerSchema,
  evaluatorsListSchema,
  runJobSchema,
} from './evaluators'
import { listItemSchema, traceNodeShape } from './search'

/**
 * LoopTrace's `/openapi.json` as the Console's production serves it to the factory's tenant at
 * `GET /v1/lens/openapi.json` (loop-trace `develop-f54ccb8`, recorded 2026-12-31 23:30 UTC from the production Console). A new call the factory makes goes into `TRACE_ROUTES`, and this test fails until the
 * recorded document lists it.
 */
const document = JSON.parse(
  readFileSync(join(__dirname, '../../test/recorded', RECORDED_OPENAPI_FILE), 'utf8'),
) as {
  paths: Record<string, Record<string, unknown>>
  components: { schemas: Record<string, Schema> }
}

type Schema = {
  $ref?: string
  type?: string
  enum?: unknown[]
  properties?: Record<string, Schema>
  items?: Schema
  oneOf?: Schema[]
}

const resolve = (schema: Schema): Schema =>
  schema.$ref
    ? resolve(document.components.schemas[schema.$ref.replace('#/components/schemas/', '')]!)
    : schema

/** The properties every branch of a schema has: a `oneOf` (an evaluator of either kind) answers only those for sure. */
const propertiesOf = (schema: Schema): string[] => {
  if (!schema.oneOf) return Object.keys(schema.properties ?? {})
  const [first, ...rest] = schema.oneOf.map((branch) => propertiesOf(resolve(branch)))
  return first!.filter((key) => rest.every((keys) => keys.includes(key)))
}

/** The properties of the object at `at` under a component, stepping into arrays. */
function propertiesAt(component: string, at: readonly string[]): string[] {
  let schema = resolve({ $ref: `#/components/schemas/${component}` })
  for (const key of at) {
    schema = resolve(schema.properties![key]!)
    if (schema.type === 'array') schema = resolve(schema.items!)
  }
  return propertiesOf(schema)
}

const propertiesSchema = (component: string, property: string): Schema =>
  resolve(resolve({ $ref: `#/components/schemas/${component}` }).properties![property]!)

const routes = Object.entries(TRACE_ROUTES) as [string, TraceRoute][]

describe("the routes the factory calls are in LoopTrace's OpenAPI document", () => {
  it.each(routes)('%s', (_, route) => {
    const operations = document.paths[engineRoutePath(route.path)]
    expect(operations, `${route.path} is not a path of LoopTrace`).toBeDefined()
    expect(operations![route.method.toLowerCase()], `${route.method} ${route.path}`).toBeDefined()
  })

  it.each(routes.filter(([, r]) => r.reads))('%s answers every field the factory reads', (_, r) => {
    const status = r.reads!.status ?? '200'
    const answer = (
      document.paths[engineRoutePath(r.path)]![r.method.toLowerCase()] as {
        responses: Record<string, { content?: { 'application/json'?: { schema: Schema } } }>
      }
    ).responses[status]
    expect(
      answer?.content?.['application/json'],
      `${r.path} documents no ${status} answer`,
    ).toBeDefined()
    const ok = answer!.content!['application/json']!.schema
    // A route the document gives no schema for is read against the component LoopTrace builds its answer from.
    if (ok.$ref) expect(ok.$ref).toBe(`#/components/schemas/${r.reads!.component}`)
    const documented = propertiesAt(r.reads!.component, r.reads!.at)
    const missing = r.reads!.fields.filter((f) => !documented.includes(f))
    expect(missing).toEqual([...(r.reads!.undocumented ?? [])])
    for (const also of r.reads!.also ?? []) {
      const there = propertiesAt(r.reads!.component, also.at)
      expect(
        also.fields.filter((f) => !there.includes(f)),
        also.at.join('.'),
      ).toEqual([])
    }
  })

  it.each(routes.filter(([, r]) => r.sends))('%s sends only fields LoopTrace takes', (_, r) => {
    const operation = document.paths[engineRoutePath(r.path)]![r.method.toLowerCase()] as {
      requestBody?: { content: { 'application/json': { schema: Schema } } }
    }
    expect(operation.requestBody, `${r.path} documents no request body`).toBeDefined()
    expect(operation.requestBody!.content['application/json'].schema.$ref).toBe(
      `#/components/schemas/${r.sends!.component}`,
    )
    const documented = propertiesAt(r.sends!.component, [])
    expect(r.sends!.fields.filter((f) => !documented.includes(f))).toEqual([])
  })

  it('a calibration is asked with exactly the fields the contract declares', () => {
    const ask = calibrationAsk(scorerOf('efficiency')!, {
      from: new Date('2026-11-28T12:00:00Z'),
      to: new Date('2026-12-28T12:00:00Z'),
    })
    expect(Object.keys(ask).sort()).toEqual([...TRACE_ROUTES.calibrate.sends.fields].sort())
    const resolutions = propertiesSchema('CalibrationRequestBody', 'truthResolution').enum
    expect(resolutions).toContain(ask.truthResolution)
  })

  it('the list is read with exactly the fields the contract declares', () => {
    expect(Object.keys(listItemSchema.shape).sort()).toEqual(
      [...TRACE_ROUTES.list.reads.fields].sort(),
    )
  })

  it('an evaluator and a calibration are read with exactly the fields the contract declares', () => {
    expect(Object.keys(evaluatorAnswerSchema.shape).sort()).toEqual(
      [...TRACE_ROUTES.evaluator.reads.fields].sort(),
    )
    expect(Object.keys(calibrationAnswerSchema.shape).sort()).toEqual(
      [...TRACE_ROUTES.calibrate.reads.fields].sort(),
    )
  })

  it('the evaluator list and an evaluator update are read with exactly the fields the contract declares (#1885)', () => {
    expect(Object.keys(evaluatorsListSchema.shape.evaluators.element.shape).sort()).toEqual(
      [...TRACE_ROUTES.evaluators.reads.fields].sort(),
    )
    expect(Object.keys(evaluatorAnswerSchema.shape).sort()).toEqual(
      [...TRACE_ROUTES.evaluatorUpdate.reads.fields].sort(),
    )
    const update = document.paths[engineRoutePath(TRACE_ROUTES.evaluatorUpdate.path)]!.put as {
      responses: { '200': { content: { 'application/json': { schema: Schema } } } }
    }
    expect(update.responses['200'].content['application/json'].schema.$ref).toBe(
      '#/components/schemas/EvaluatorRecord',
    )
  })

  it('the span tree is read with exactly the fields the contract declares (#1929)', () => {
    expect(Object.keys(traceNodeShape).sort()).toEqual([...TRACE_ROUTES.detail.reads.fields].sort())
  })

  it('a run job is read with exactly the fields the contract declares (#1754, #1929)', () => {
    // `result` is what an older LoopTrace nested the counts in; the one the document describes sends none.
    const read = Object.keys(runJobSchema.shape).filter((field) => field !== 'result')
    expect(read.sort()).toEqual([...TRACE_ROUTES.evaluatorRunJob.reads.fields].sort())
  })

  it('an evaluation is read with exactly the fields the contract declares (#1745)', () => {
    expect(Object.keys(evaluationAnswerSchema.shape).sort()).toEqual(
      [...TRACE_ROUTES.evaluations.reads.fields].sort(),
    )
    const params = (
      document.paths[engineRoutePath(TRACE_ROUTES.evaluations.path)]!.get as {
        parameters: { name: string }[]
      }
    ).parameters.map((p) => p.name)
    expect(params).toEqual(expect.arrayContaining(['from', 'to', 'label', 'cursor', 'limit']))
  })
})

it('names the recorded copy by the git sha the doctor compares LoopTrace with (#1894)', () => {
  const recorded = `../../test/recorded/looptrace-${RECORDED_LOOPTRACE.gitSha}-openapi.json`
  expect(existsSync(join(__dirname, recorded))).toBe(true)
})
