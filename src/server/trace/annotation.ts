/**
 * A person's label of a pass as LoopTrace receives it (#1890): a `HUMAN` annotation named `truth_<scorer>` on the
 * pass's root span, beside the outcome's `eval.truth_<scorer>` spans (`truth.ts`). LoopTrace keeps one annotation per
 * span, name and annotator kind, the latest write winning, so a changed label is posted again over the old one and a
 * removed label is deleted. Its calibration reads them with `groundTruth: {source: 'annotation', name, annotatorKind}`.
 *
 * The recorded OpenAPI document gives neither route a request body: the body is LoopTrace's annotation key (span,
 * name, annotator kind) and, on a post, the label.
 */

import type { ScorerKey } from '../scoring/scorers'

import { traceBase, traceHeaders, traceUrl, TRACE_ROUTES, type TraceEnv } from './contract'
import { spanIdOf, traceIdOf } from './spans'
import { truthEvaluationOf } from './truth'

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
 * Posts or deletes the annotation. Throws on any answer but a 2xx, so the queue retries the job, except a 404 to a
 * delete: the annotation is gone already. With no base set, sends nothing.
 */
export async function sendAnnotation(
  annotation: Annotation,
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const base = traceBase(env)
  if (!base) return false
  const route = annotation.remove ? TRACE_ROUTES.annotationDelete : TRACE_ROUTES.annotate
  const response = await send(traceUrl(base, route, { traceId: annotation.traceId }), {
    method: route.method,
    headers: { 'content-type': 'application/json', ...traceHeaders(env) },
    body: JSON.stringify(annotation.body),
    signal: AbortSignal.timeout(30_000),
  })
  if (annotation.remove && response.status === 404) return true
  if (!response.ok) throw new Error(`the annotation endpoint answered ${response.status}`)
  return true
}
