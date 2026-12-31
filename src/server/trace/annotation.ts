/**
 * A person's label of a pass as LoopTrace receives it (#1890): a `HUMAN` annotation named `truth_<scorer>` on the
 * pass's root span, beside the outcome's `eval.truth_<scorer>` spans (`truth.ts`). LoopTrace keeps one annotation per
 * span, name and annotator kind, the latest write winning, so a changed label is posted again over the old one and a
 * removed label is deleted. Its calibration reads them with `groundTruth: {source: 'annotation', name, annotatorKind}`.
 *
 * The recorded OpenAPI document gives neither route a request body. A post sends LoopTrace's annotation key (span,
 * name, annotator kind) and the label as its JSON body; a delete sends no body and the key as query parameters
 * (`name`, `spanId`, `annotatorKind`), which is where LoopTrace's delete route reads it: given in a body, it is ignored
 * and the route deletes the trace's `feedback` annotation instead (review of #1905).
 */

import type { ScorerKey } from '../scoring/scorers'

import { traceBase, traceHeaders, traceUrl, TRACE_ROUTES, type TraceEnv } from './contract'
import { spanIdOf, traceIdOf } from './spans'
import { truthEvaluationOf } from './truth'
import { LoopTraceRateLimited, retryAfterMs } from './evaluators'

/** The annotator kind of a person's label. */
export const HUMAN_ANNOTATOR = 'HUMAN'

/** A person's label of a pass for a scorer, or `null` for one removed: what the annotation is made of. */
export type Annotation = {
  traceId: string
  body: { spanId: string; name: string; annotatorKind: string; label?: string }
  /** Whether the annotation is put (a label) or taken off (none). */
  remove: boolean
}

export function annotationOf(runId: number, scorer: ScorerKey, label: string | null): Annotation {
  const key = {
    spanId: spanIdOf(runId, 'root'),
    name: truthEvaluationOf(scorer),
    annotatorKind: HUMAN_ANNOTATOR,
  }
  return label === null
    ? { traceId: traceIdOf(runId), body: key, remove: true }
    : { traceId: traceIdOf(runId), body: { ...key, label }, remove: false }
}

/**
 * LoopTrace's rate limit refused the annotation (429). It carries the wait as `retryAfterSeconds`, which the job
 * runner reads from any error, so the queue asks again after LoopTrace's `Retry-After` rather than its backoff.
 */
export class AnnotationRateLimited extends LoopTraceRateLimited {
  readonly retryAfterSeconds: number

  constructor(waitMs: number) {
    super('the annotation endpoint answered 429', waitMs)
    this.name = 'AnnotationRateLimited'
    this.retryAfterSeconds = Math.ceil(waitMs / 1000)
  }
}

/** The URL of the annotation's route: a delete carries the key in its query, as LoopTrace reads it. */
export function annotationUrl(base: string, annotation: Annotation): string {
  const route = annotation.remove ? TRACE_ROUTES.annotationDelete : TRACE_ROUTES.annotate
  const url = traceUrl(base, route, { traceId: annotation.traceId })
  if (!annotation.remove) return url
  const { name, spanId, annotatorKind } = annotation.body
  return `${url}?${new URLSearchParams({ name, spanId, annotatorKind })}`
}

/**
 * Posts or deletes the annotation. Throws on any answer but a 2xx, so the queue retries the job, except a 404 to a
 * delete: the annotation is gone already. A 429 throws `AnnotationRateLimited` with LoopTrace's `Retry-After` as
 * `retryAfterSeconds`, which the job runner waits for; that it does not spend an attempt is #1906's. With no base
 * set, sends nothing.
 */
export async function sendAnnotation(
  annotation: Annotation,
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const base = traceBase(env)
  if (!base) return false
  const route = annotation.remove ? TRACE_ROUTES.annotationDelete : TRACE_ROUTES.annotate
  const response = await send(
    annotationUrl(base, annotation),
    annotation.remove
      ? {
          method: route.method,
          headers: traceHeaders(env, route),
          signal: AbortSignal.timeout(30_000),
        }
      : {
          method: route.method,
          headers: { 'content-type': 'application/json', ...traceHeaders(env, route) },
          body: JSON.stringify(annotation.body),
          signal: AbortSignal.timeout(30_000),
        },
  )
  if (annotation.remove && response.status === 404) return true
  if (response.status === 429) {
    throw new AnnotationRateLimited(retryAfterMs(response.headers?.get('retry-after') ?? null))
  }
  if (!response.ok) throw new Error(`the annotation endpoint answered ${response.status}`)
  return true
}
