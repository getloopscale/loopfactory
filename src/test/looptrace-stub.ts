import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A LoopTrace behind the console prefix that answers the evaluator and monitor routes the factory calls, each
 * answer checked against LoopTrace's own OpenAPI document recorded at loop-trace `c0f0f305`: a field the document
 * does not describe, or a required one left out, throws in the test instead of passing against a shape LoopTrace
 * never answers.
 */

type Schema = {
  $ref?: string
  type?: string
  properties?: Record<string, Schema>
  required?: string[]
  items?: Schema
  oneOf?: Schema[]
}

const document = JSON.parse(
  readFileSync(join(__dirname, 'recorded/looptrace-c0f0f305-2026-12-28-openapi.json'), 'utf8'),
) as { components: { schemas: Record<string, Schema> } }

const resolve = (schema: Schema): Schema =>
  schema.$ref
    ? resolve(document.components.schemas[schema.$ref.replace('#/components/schemas/', '')]!)
    : schema

/** Whether `value` has only documented fields and every required one, for one of the variants of a `oneOf`. */
function conforms(schema: Schema, value: unknown, path: string): string | null {
  const s = resolve(schema)
  if (s.oneOf) {
    const failures = s.oneOf.map((variant) => conforms(variant, value, path))
    return failures.some((f) => f === null) ? null : failures.join('; ')
  }
  if (s.type === 'array') {
    if (!Array.isArray(value)) return `${path} is not an array`
    for (const [i, item] of value.entries()) {
      const failed = conforms(s.items!, item, `${path}[${i}]`)
      if (failed) return failed
    }
    return null
  }
  if (s.type !== 'object' || !s.properties) return null
  const record = value as Record<string, unknown>
  const extra = Object.keys(record).filter((k) => !(k in s.properties!))
  if (extra.length > 0) return `${path} has undocumented ${extra.join(', ')}`
  const missing = (s.required ?? []).filter((k) => !(k in record))
  if (missing.length > 0) return `${path} lacks ${missing.join(', ')}`
  for (const [k, v] of Object.entries(record)) {
    const failed = conforms(s.properties[k]!, v, `${path}.${k}`)
    if (failed) return failed
  }
  return null
}

/** An answer of `component`, refused unless the recorded document allows it. */
export function documented(component: string, value: unknown): unknown {
  const failed = conforms({ $ref: `#/components/schemas/${component}` }, value, component)
  if (failed) throw new Error(`the stub's answer is not what LoopTrace documents: ${failed}`)
  return value
}

export const STUB_BASE = 'http://127.0.0.1:4320/v1/lens'

export type StubCall = { method: string; path: string; body: unknown; authorization: string | null }

/** The stub: `fetch` for the client, the calls it got, and the evaluators and monitors it holds. */
export function stubLoopTrace(options: { evaluators?: { id: string; name: string }[] } = {}) {
  const calls: StubCall[] = []
  const evaluators = [...(options.evaluators ?? [])]
  const monitors: { id: string; request: Record<string, unknown> }[] = []
  const created = '2026-12-28T12:00:00.000Z'
  const evaluatorRecord = (e: { id: string; name: string }) => ({
    id: e.id,
    createdAt: created,
    name: e.name,
    target: '',
    enabled: false,
    autoEnabled: false,
    sampling: 0,
    filter: [],
    kind: 'rule',
    config: { predicate: '' },
  })
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined
    const path = url.pathname.replace(/^\/v1\/lens/, '')
    calls.push({
      method,
      path,
      body,
      authorization: new Headers(init?.headers).get('authorization'),
    })
    if (!url.pathname.startsWith('/v1/lens/')) return new Response('not found', { status: 404 })
    if (method === 'POST' && path === '/evaluators') {
      // LoopTrace upserts an evaluator by name.
      const name = String(body!.name)
      let made = evaluators.find((e) => e.name === name)
      if (!made) {
        made = { id: `ev_${evaluators.length + 1}`, name }
        evaluators.push(made)
      }
      return Response.json(documented('EvaluatorRecord', evaluatorRecord(made)))
    }
    if (method === 'POST' && path === '/monitors') {
      if (!evaluators.some((e) => e.id === body!.evaluatorId)) {
        return Response.json({ code: 'EVALUATOR_NOT_FOUND', message: 'not found' }, { status: 404 })
      }
      const id = `mon_${monitors.length + 1}`
      monitors.push({ id, request: body! })
      const {
        evaluatorId,
        operator,
        threshold,
        severity,
        windowSize,
        rateThreshold,
        webhookUrl,
        webhookSecret,
      } = body as Record<string, unknown>
      return Response.json(
        documented('CreatedMonitorRecord', {
          id,
          createdAt: created,
          evaluatorId,
          operator,
          threshold,
          enabled: true,
          severity,
          windowSize,
          rateThreshold,
          webhookUrl,
          webhookSecret,
        }),
      )
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch
  return { fetch, calls, evaluators, monitors }
}
