/**
 * Posts an OTLP JSON payload to LoopTrace's ingest route under the console base (`contract.ts`). Only the
 * `export-trace` job calls it: a run never waits for the export.
 */

import { traceBase, traceHeaders, traceUrl, TRACE_ROUTES, type TraceEnv } from './contract'
import { limitOf, TraceRateLimited } from './rate-limit'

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
  // A refusal for the rate limit (a 429, or a 503 with `Retry-After`) is a wait, not a failure (#1906).
  const wait = response.ok
    ? undefined
    : limitOf(response.status, response.headers?.get('retry-after') ?? null)
  if (wait !== undefined) throw new TraceRateLimited(response.status, wait)
  if (!response.ok) throw new Error(`the trace endpoint answered ${response.status}`)
  return true
}

/**
 * Adds tags to one trace (#1891). LoopTrace keeps a tag once, so a retry sends the same tags again harmlessly.
 * Throws on any answer but a 2xx, so the queue retries the job. With no base set, sends nothing.
 */
export async function tagTrace(
  traceId: string,
  tags: readonly string[],
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const base = traceBase(env)
  if (!base || tags.length === 0) return false
  const response = await send(traceUrl(base, TRACE_ROUTES.tags, { traceId }), {
    method: TRACE_ROUTES.tags.method,
    headers: { 'content-type': 'application/json', ...traceHeaders(env) },
    body: JSON.stringify({ tags }),
    signal: AbortSignal.timeout(30_000),
  })
  // A refusal for the rate limit (a 429, or a 503 with `Retry-After`) is a wait, not a failure (#1906).
  const wait = response.ok
    ? undefined
    : limitOf(response.status, response.headers?.get('retry-after') ?? null)
  if (wait !== undefined) throw new TraceRateLimited(response.status, wait)
  if (!response.ok) throw new Error(`the trace tags route answered ${response.status}`)
  return true
}
