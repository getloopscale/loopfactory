import { z } from 'zod'

import { traceUrl, TRACE_ROUTES, type TraceRoute } from './contract'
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
  /** The window the monitor holds now, as the `data` of a breach names it. */
  breachWindow(id: string): Promise<BreachWindow>
  /** The monitor's webhook deliveries, as LoopTrace lists them. */
  deliveries(id: string): Promise<MonitorDeliveryRecord[]>
}

const evaluatorSchema = z.object({ id: z.string(), name: z.string() })
const monitorSchema = z.object({ id: z.string() })
const monitorListSchema = z.object({ monitors: z.array(monitorSchema) })

/**
 * The window of a monitor (#1887). LoopTrace's document gives `breach-window` no schema, so the factory reads the
 * fields a breach's webhook carries in its `data` (`monitor-webhook.ts`), at the top or under `window` or `data`,
 * and decides over the traces named, never over a flag.
 */
const windowFields = z.object({
  value: z.number().nullable().optional(),
  windowSize: z.number().int().positive().optional(),
  evaluatedCount: z.number().int().nonnegative().optional(),
  breachCount: z.number().int().nonnegative().optional(),
  traceIds: z.array(z.string()).optional(),
})
const breachWindowSchema = z
  .looseObject({ window: windowFields.optional(), data: windowFields.optional() })
  .transform((body, ctx) => {
    const fields = windowFields.safeParse(body.window ?? body.data ?? body)
    if (!fields.success) {
      ctx.addIssue({ code: 'custom', message: 'not a window' })
      return z.NEVER
    }
    const f = fields.data
    return {
      value: f.value ?? null,
      windowSize: f.windowSize ?? null,
      evaluatedCount: f.evaluatedCount ?? f.traceIds?.length ?? 0,
      breachCount: f.breachCount ?? f.traceIds?.length ?? 0,
      traceIds: f.traceIds ?? [],
    }
  })
export type BreachWindow = {
  value: number | null
  windowSize: number | null
  evaluatedCount: number
  breachCount: number
  /** The breaching traces of the window. */
  traceIds: string[]
}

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

/** The client over the console base and its key. Each answer is read with Zod; anything else throws. */
export function looptraceMonitors(
  base: string,
  headers: Record<string, string>,
  send: typeof fetch = fetch,
): LoopTraceMonitors {
  async function call<T>(
    route: TraceRoute,
    schema: z.ZodType<T>,
    body?: unknown,
    params: Record<string, string> = {},
    gone?: T,
  ): Promise<T> {
    let response: Response
    try {
      response = await send(traceUrl(base, route, params), {
        method: route.method,
        headers: {
          ...headers,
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
    async breachWindow(id) {
      return call(TRACE_ROUTES.breachWindow, breachWindowSchema, undefined, { id })
    },
    async deliveries(id) {
      return (await call(TRACE_ROUTES.monitorDeliveries, deliveriesSchema, undefined, { id }))
        .deliveries
    },
  }
}
