import { createHash } from 'node:crypto'

import { failed, labelOf, scorerOf, type ScorerKey } from '../scoring/scorers'

import { attributes, double, SESSION_ATTRIBUTE, sessionOf, spanIdOf, traceIdOf } from './spans'

/**
 * A scorer's ground truth on a pass, as LoopTrace receives it (#1706): the outcome label the factory recorded for
 * that pass and scorer (`outcomeLabels` in `scoring/outcome.ts`), sent as one new span on the pass's trace with
 * `eval.truth_<scorer>.label` and `.score`. LoopTrace calibrates each scorer's evaluator against its own truth, never
 * against the task's fate (`eval.outcome.*`), which says nothing of what most judges judge.
 *
 * LoopTrace never replaces a span, so every write of a label is a span of its own, at the time it was written: a label
 * that changes, comes back, or is withdrawn (`UNSETTLED_LABEL`) is a newer span, and the calibration pairs a pass with
 * the newest (`TRUTH_RESOLUTION` in `scoring/looptrace-calibration.ts`), which is the label the factory holds now.
 */

/** The label of a truth the outcome no longer says: in neither side of the mapping, so LoopTrace pairs nothing. */
export const UNSETTLED_LABEL = 'unsettled'

/** The name of a scorer's truth in LoopTrace: `eval.truth_<scorer>.*`. */
export const truthEvaluationOf = (scorer: ScorerKey) => `truth_${scorer}`

export type SentTruth = { scorer: ScorerKey; label: string; at: Date }

/** 1 for a label the scorer counts as a pass, 0 for a fail, null for one that is neither (unsettled, cannot tell). */
export function truthScoreOf(scorer: ScorerKey, label: string): 0 | 1 | null {
  const own = scorerOf(scorer)
  const found = own && labelOf(own, label)
  if (!found || !found.judged) return null
  return failed(found) ? 0 : 1
}

/**
 * A span id of its own for each write of a label: never one of the pass's (`spanIdOf`), the same on a retry, and a
 * new one when the same label is written again later, since LoopTrace would keep the first span with that id.
 */
export const truthSpanIdOf = (runId: number, scorer: ScorerKey, label: string, at: Date) =>
  createHash('sha256')
    .update(`loopfactory:truth:${runId}:${scorer}:${label}:${at.getTime()}`)
    .digest('hex')
    .slice(0, 16)

const nano = (at: Date) => String(BigInt(at.getTime()) * 1_000_000n)

/** One span on the pass's trace, under its root, that carries the scorer's truth, timed when it was written. */
export function truthToOtlp(runId: number, taskId: number, truth: SentTruth) {
  const session = sessionOf(taskId)
  const key = `eval.${truthEvaluationOf(truth.scorer)}`
  const span = {
    traceId: traceIdOf(runId),
    spanId: truthSpanIdOf(runId, truth.scorer, truth.label, truth.at),
    parentSpanId: spanIdOf(runId, 'root'),
    name: `${truthEvaluationOf(truth.scorer)}: ${truth.label}`,
    kind: 1 as const,
    startTimeUnixNano: nano(truth.at),
    endTimeUnixNano: nano(truth.at),
    attributes: attributes({
      [SESSION_ATTRIBUTE]: session,
      'gen_ai.conversation.id': session,
      'factory.task_id': taskId,
      [`${key}.label`]: truth.label,
      [`${key}.score`]: double(truthScoreOf(truth.scorer, truth.label)),
    }),
    status: { code: 1 as const },
  }
  return {
    resourceSpans: [
      {
        resource: { attributes: attributes({ 'service.name': 'loopfactory' }) },
        scopeSpans: [{ scope: { name: 'loopfactory.trace' }, spans: [span] }],
      },
    ],
  }
}
