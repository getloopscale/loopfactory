import { z } from 'zod'

import { traceHeaders, traceUrl, TRACE_ROUTES, type TraceEnv, type TraceRoute } from './contract'
import { evaluatorBody } from './evaluators'
import { OUTCOME_EVALUATION } from './outcome'

/**
 * The monitors the factory creates in LoopTrace (#1669), and the `outcome` evaluator they need. The verdicts named
 * `outcome` come from the spans the factory sends (`trace/outcome.ts`), not from this evaluator: LoopTrace refuses a
 * monitor without an evaluator to hang it on, so the factory keeps one by that name as it keeps a scorer's
 * (`evaluatorBody`): off, never run, and judging no span.
 */

/** LoopTrace did not answer, or answered something the factory cannot read. */
export class LoopTraceRefused extends Error {}

/** What the factory asks for, as loop-trace `monitorSchema` (`evaluator.ts`) accepts it at `c0f0f305`. */
export type MonitorRequest = {
  evaluatorId: string
  operator: 'lt'
  threshold: number
  severity: 'critical'
  windowSize: number
  rateThreshold: number
  webhookUrl: string
  webhookSecret: string
}

export type LoopTraceMonitors = {
  /** The id of the `outcome` evaluator, created or put back (LoopTrace upserts it by name). */
  outcomeEvaluator(): Promise<string>
  /** Creates a monitor and answers its id. */
  createMonitor(request: MonitorRequest): Promise<string>
  /** The ids of the workspace's monitors. */
  listMonitors(): Promise<string[]>
  /** Deletes a monitor. One LoopTrace no longer has (404) counts as deleted. */
  deleteMonitor(id: string): Promise<void>
  /** The counts of the monitor's last `seconds` seconds, a positive integer as LoopTrace requires. */
  breachWindow(id: string, seconds: number): Promise<BreachWindow>
  /** The traces that breach the monitor, the same ids a breach's webhook names. */
  breaches(id: string): Promise<string[]>
  /** The monitor's webhook deliveries, as LoopTrace lists them. */
  deliveries(id: string): Promise<MonitorDeliveryRecord[]>
}

const evaluatorSchema = z.object({ id: z.string(), name: z.string() })
const monitorSchema = z.object({ id: z.string() })
const monitorListSchema = z.object({ monitors: z.array(monitorSchema) })

/**
 * What `GET /monitors/{id}/breach-window?window=<seconds>` answers (#1887): counts over the last `window` seconds,
 * never traces (`monitorBreachWindow` in LoopTrace), and nothing else, so the schema is strict. The document gives it
 * no schema (loop-trace#120).
 */
const breachWindowSchema = z
  .object({
    breachCount: z.number().int().nonnegative(),
    evaluatedCount: z.number().int().nonnegative(),
    hasData: z.boolean(),
    guardExists: z.boolean(),
    monitorExists: z.boolean(),
    windowSeconds: z.number().int().positive(),
  })
  .strict()
export type BreachWindow = z.infer<typeof breachWindowSchema>

/** What `GET /monitors/{id}/breaches` answers: the breaching traces (#1887), and nothing else. No schema in the document. */
const breachesSchema = z.object({ traceIds: z.array(z.string()) }).strict()

const deliverySchema = z.object({
  id: z.string(),
  eventType: z.string(),
  status: z.enum(['pending', 'delivering', 'delivered', 'failed']),
  attempts: z.number().int(),
  lastResponseStatus: z.number().int().optional(),
  lastError: z.string().optional(),
  createdAt: z.string(),
})
export type MonitorDeliveryRecord = z.infer<typeof deliverySchema>
const deliveriesSchema = z.object({ deliveries: z.array(deliverySchema) })

/**
 * The client over the console base, with the key of each route (`traceHeaders`). Each answer is read with Zod;
 * anything else throws.
 */
export function looptraceMonitors(
  base: string,
  env: TraceEnv,
  send: typeof fetch = fetch,
): LoopTraceMonitors {
  async function call<T>(
    route: TraceRoute,
    schema: z.ZodType<T>,
    body?: unknown,
    params: Record<string, string> = {},
    gone?: T,
    query?: Record<string, string>,
  ): Promise<T> {
    let response: Response
    const search = query ? `?${new URLSearchParams(query)}` : ''
    // A `DELETE` with no delete key throws `TraceDeleteKeyMissing` here, unsent, to the caller's own handling.
    const key = traceHeaders(env, route)
    try {
      response = await send(`${traceUrl(base, route, params)}${search}`, {
        method: route.method,
        headers: {
          ...key,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      throw new LoopTraceRefused(
        `LoopTrace did not answer ${route.method} ${route.path}: ${String(error)}`,
      )
    }
    if (response.status === 404 && gone !== undefined) return gone
    if (!response.ok) {
      throw new LoopTraceRefused(
        `LoopTrace answered ${response.status} to ${route.method} ${route.path}`,
      )
    }
    const parsed = schema.safeParse(await response.json().catch(() => undefined))
    if (!parsed.success) {
      throw new LoopTraceRefused(
        `LoopTrace answered ${route.method} ${route.path} with something the factory cannot read`,
      )
    }
    return parsed.data
  }

  return {
    async outcomeEvaluator() {
      return (
        await call(TRACE_ROUTES.evaluator, evaluatorSchema, evaluatorBody(OUTCOME_EVALUATION))
      ).id
    },
    async createMonitor(request) {
      return (await call(TRACE_ROUTES.createMonitor, monitorSchema, request)).id
    },
    async listMonitors() {
      return (await call(TRACE_ROUTES.listMonitors, monitorListSchema)).monitors.map((m) => m.id)
    },
    async deleteMonitor(id) {
      await call(TRACE_ROUTES.deleteMonitor, z.unknown(), undefined, { id }, null)
    },
    async breachWindow(id, seconds) {
      if (!Number.isInteger(seconds) || seconds < 1) {
        throw new RangeError(`a breach window is a positive integer of seconds, not ${seconds}`)
      }
      return call(TRACE_ROUTES.breachWindow, breachWindowSchema, undefined, { id }, undefined, {
        window: String(seconds),
      })
    },
    async breaches(id) {
      return (await call(TRACE_ROUTES.breaches, breachesSchema, undefined, { id })).traceIds
    },
    async deliveries(id) {
      return (await call(TRACE_ROUTES.monitorDeliveries, deliveriesSchema, undefined, { id }))
        .deliveries
    },
  }
}
