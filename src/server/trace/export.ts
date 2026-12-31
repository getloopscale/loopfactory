/**
 * Posts an OTLP JSON payload to LoopTrace's ingest route under the console base (`contract.ts`). Only the
 * `export-trace` job calls it: a run never waits for the export.
 */

import { traceBase, traceHeaders, traceUrl, TRACE_ROUTES, type TraceEnv } from './contract'
import { limitOf, TraceRateLimited } from './rate-limit'

export type { TraceEnv } from './contract'

/**
 * A 2xx answer whose OTLP `partial_success` names rejected spans (#1888): what LoopTrace refused was not delivered,
 * so the job fails and gives back its `trace_sent` claim for a retry or a resend to send it again.
 */
export class TraceRejectedError extends Error {
  constructor(
    readonly rejected: number,
    readonly reason: string,
  ) {
    super(`LoopTrace rejected ${rejected} span(s): ${reason || 'no message given'}`)
    this.name = 'TraceRejectedError'
  }
}

/** The rejected spans and LoopTrace's message of an answer's `partial_success`, in OTLP JSON's camelCase or not. */
function rejectionOf(body: unknown): { rejected: number; reason: string } {
  if (typeof body !== 'object' || body === null) return { rejected: 0, reason: '' }
  const record = body as Record<string, unknown>
  const partial = record.partialSuccess ?? record.partial_success
  if (typeof partial !== 'object' || partial === null) return { rejected: 0, reason: '' }
  const fields = partial as Record<string, unknown>
  // OTLP JSON writes an int64 as a string.
  const rejected = Number(fields.rejectedSpans ?? fields.rejected_spans ?? 0)
  const message = fields.errorMessage ?? fields.error_message
  return {
    rejected: Number.isFinite(rejected) ? rejected : 0,
    reason: typeof message === 'string' ? message : '',
  }
}

/** The answer's JSON, or undefined for a body that is empty or not JSON: such an answer rejected nothing. */
async function bodyOf(response: Response): Promise<unknown> {
  if (typeof response.text !== 'function') return undefined
  try {
    return JSON.parse(await response.text())
  } catch {
    return undefined
  }
}

/**
 * `send`, throwing `TraceRateLimited` on a refusal for the rate limit (a 429, or a 503 with `Retry-After`): a wait,
 * not a failure (#1906). Every other answer comes back as it is.
 */
function rateLimited(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await send(input, init)
    const wait = response.ok
      ? undefined
      : limitOf(response.status, response.headers?.get('retry-after') ?? null)
    if (wait !== undefined) throw new TraceRateLimited(response.status, wait)
    return response
  }
}

/**
 * Throws on any answer but a 2xx, so the queue retries the job, and with `TraceRejectedError` on a 2xx that rejected
 * spans. With no base set, sends nothing.
 */
export async function exportTrace(
  payload: unknown,
  env: TraceEnv = process.env,
  rawSend: typeof fetch = fetch,
): Promise<boolean> {
  const send = rateLimited(rawSend)
  const base = traceBase(env)
  if (!base) return false
  const response = await send(traceUrl(base, TRACE_ROUTES.ingest), {
    method: TRACE_ROUTES.ingest.method,
    headers: { 'content-type': 'application/json', ...traceHeaders(env, TRACE_ROUTES.ingest) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`the trace endpoint answered ${response.status}`)
  const { rejected, reason } = rejectionOf(await bodyOf(response))
  if (rejected > 0) throw new TraceRejectedError(rejected, reason)
  return true
}

/**
 * Adds tags to one trace (#1891), one call per tag since LoopTrace's route takes `{tag}`. LoopTrace keeps a tag
 * once, so a retry sends the same tags again harmlessly. Throws on any answer but a 2xx, naming the tag, so the
 * queue retries the job. With no base set, sends nothing.
 */
export async function tagTrace(
  traceId: string,
  tags: readonly string[],
  env: TraceEnv = process.env,
  rawSend: typeof fetch = fetch,
): Promise<boolean> {
  const send = rateLimited(rawSend)
  const base = traceBase(env)
  if (!base || tags.length === 0) return false
  for (const tag of tags) {
    const response = await send(traceUrl(base, TRACE_ROUTES.tags, { traceId }), {
      method: TRACE_ROUTES.tags.method,
      headers: { 'content-type': 'application/json', ...traceHeaders(env, TRACE_ROUTES.tags) },
      body: JSON.stringify({ tag }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      throw new Error(`the trace tags route answered ${response.status} for the tag ${tag}`)
    }
  }
  return true
}
