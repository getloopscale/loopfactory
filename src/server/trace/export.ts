/**
 * Posts an OTLP JSON payload to LoopTrace's ingest route under the console base (`contract.ts`). Only the
 * `export-trace` job calls it: a run never waits for the export.
 */

import { traceBase, traceHeaders, traceUrl, TRACE_ROUTES, type TraceEnv } from './contract'

export type { TraceEnv } from './contract'

/** Throws on any answer but a 2xx, so the queue retries the job. With no base set, sends nothing. */
export async function exportTrace(
  payload: unknown,
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const base = traceBase(env)
  if (!base) return false
  const response = await send(traceUrl(base, TRACE_ROUTES.ingest), {
    method: TRACE_ROUTES.ingest.method,
    headers: { 'content-type': 'application/json', ...traceHeaders(env) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`the trace endpoint answered ${response.status}`)
  return true
}
