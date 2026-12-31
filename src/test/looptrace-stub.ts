import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { RECORDED_OPENAPI_FILE } from '../server/trace/contract'

/**
 * A LoopTrace behind the console prefix that answers the evaluator and monitor routes the factory calls, each
 * answer checked against LoopTrace's own OpenAPI document recorded at loop-trace `v0.72.1`: a field the document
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
  readFileSync(join(__dirname, 'recorded', RECORDED_OPENAPI_FILE), 'utf8'),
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

/** A delivery of a monitor as `MonitorDeliveriesResponse` lists it. */
export type StubDelivery = {
  id: string
  eventType: string
  status: 'pending' | 'delivering' | 'delivered' | 'failed'
  attempts: number
  lastResponseStatus?: number
  lastError?: string
  createdAt: string
}

/**
 * The stub: `fetch` for the client, the calls it got, and the evaluators and monitors it holds. A test sets a
 * monitor's breaching traces (`breaches`) and its deliveries, and `refuse` answers a method and path pattern with a
 * status instead. `breaches` answers `{traceIds}` and `breach-window` the counts LoopTrace's handler answers, with
 * the 400 `INVALID_WINDOW` it gives a `window` that is not a positive integer of seconds (loop-trace#120).
 */
export function stubLoopTrace(
  options: {
    evaluators?: { id: string; name: string }[]
    /**
     * The workspace's two keys, checked by method as the Console checks them (#1925): a `DELETE` is answered 403
     * unless it carries `delete`, and any other method unless it carries `main`. Unset, no key is checked.
     */
    keys?: { main: string; delete: string }
  } = {},
) {
  const calls: StubCall[] = []
  const evaluators = [...(options.evaluators ?? [])]
  const monitors: { id: string; request: Record<string, unknown> }[] = []
  const breaches = new Map<string, string[]>()
  const deliveries = new Map<string, StubDelivery[]>()
  const refuse: { method: string; path: RegExp; status: number }[] = []
  let made = 0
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
    if (options.keys) {
      const key = method === 'DELETE' ? options.keys.delete : options.keys.main
      if (calls.at(-1)!.authorization !== `Bearer ${key}`) {
        return Response.json(
          { code: 'FORBIDDEN', message: 'the key lacks the scope' },
          { status: 403 },
        )
      }
    }
    const refused = refuse.find((r) => r.method === method && r.path.test(path))
    if (refused) {
      return Response.json({ code: 'REFUSED', message: 'refused' }, { status: refused.status })
    }
    const monitorRecord = (m: (typeof monitors)[number]) => {
      const { evaluatorId, operator, threshold, severity, windowSize, rateThreshold, webhookUrl } =
        m.request
      return documented('MonitorRecord', {
        id: m.id,
        createdAt: created,
        evaluatorId,
        operator,
        threshold,
        enabled: true,
        severity,
        windowSize,
        rateThreshold,
        webhookUrl,
        filter: [],
      })
    }
    if (method === 'GET' && path === '/monitors') {
      return Response.json({ monitors: monitors.map(monitorRecord) })
    }
    const one = /^\/monitors\/([^/]+)(\/breach-window|\/breaches|\/deliveries)?$/.exec(path)
    if (one) {
      const id = decodeURIComponent(one[1])
      const at = monitors.findIndex((m) => m.id === id)
      if (at < 0) return Response.json({ code: 'NOT_FOUND', message: 'not found' }, { status: 404 })
      if (method === 'DELETE' && !one[2]) {
        monitors.splice(at, 1)
        return Response.json({ deleted: true })
      }
      if (method === 'GET' && one[2] === '/breaches') {
        return Response.json({ traceIds: breaches.get(id) ?? [] })
      }
      if (method === 'GET' && one[2] === '/breach-window') {
        const window = url.searchParams.get('window') ?? ''
        if (!/^[1-9]\d*$/.test(window)) {
          return Response.json(
            { code: 'INVALID_WINDOW', message: 'window must be a positive integer of seconds' },
            { status: 400 },
          )
        }
        const count = (breaches.get(id) ?? []).length
        return Response.json({
          breachCount: count,
          evaluatedCount: count,
          hasData: count > 0,
          guardExists: true,
          monitorExists: true,
          windowSeconds: Number(window),
        })
      }
      if (method === 'GET' && one[2] === '/deliveries') {
        return Response.json(
          documented('MonitorDeliveriesResponse', { deliveries: deliveries.get(id) ?? [] }),
        )
      }
    }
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
      const id = `mon_${++made}`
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
          // A monitor with no span attribute clause, as LoopTrace answers one (loop-trace#115).
          filter: [],
        }),
      )
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch
  return { fetch, calls, evaluators, monitors, breaches, deliveries, refuse }
}
