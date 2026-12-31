import { z } from 'zod'

import { traceHeaders, traceUrl, TRACE_ROUTES, type TraceEnv } from './contract'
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
}

const evaluatorSchema = z.object({ id: z.string(), name: z.string() })
const monitorSchema = z.object({ id: z.string() })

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
    route: { method: 'GET' | 'POST'; path: string },
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    let response: Response
    try {
      response = await send(traceUrl(base, route), {
        method: route.method,
        headers: {
          ...traceHeaders(env, route),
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
  }
}
