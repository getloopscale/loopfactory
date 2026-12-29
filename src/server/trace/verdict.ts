import { createHash } from 'node:crypto'

import { redactSecrets } from '../factory/transcript'

import { judgeEvaluatorName, type JudgeIdentity } from './evaluators'
import { attributes, double, SESSION_ATTRIBUTE, sessionOf, spanIdOf, traceIdOf } from './spans'

/**
 * A scorer's verdict on a pass, as LoopTrace receives it (#1670): one new span on the judged pass's trace that
 * carries `eval.<evaluator>.label`, `.score` and `.explanation`, the evaluator of the judge that gave it
 * (`judgeEvaluatorName`, #1706). LoopTrace turns those attributes into a `span_evaluation` of that name, the rows it
 * calibrates the evaluator from. It never replaces a span it has seen, so a verdict is a span of its own, never a
 * resend of the pass.
 */

/** The label LoopTrace reads as a judge that could not tell (`ABSTAIN_LABEL` in loop-trace #74). */
export const ABSTAIN_LABEL = 'abstain'

export type SentVerdict = {
  scorer: string
  /** The label the judge answered. */
  label: string
  score: number | null
  /**
   * The probability of the scorer's passing labels, from a judge that gives one (the Decisions API, #1706). Sent as
   * the score in place of the label's, an abstention's included, so LoopTrace sees where the judge's thresholds fall.
   */
  passProbability?: number | null
  /** False for the label that says the judge could not tell. */
  judged: boolean
  reason: string
  /** The judge that gave it, whose evaluator holds it. */
  judge: JudgeIdentity
  at: Date
}

/**
 * A span id of its own for each pass and evaluator: never one of the pass's, the same on a retry. Keyed by the
 * evaluator, never the scorer alone, so a verdict sent once under the scorer's name and again under its judge's is a
 * new span LoopTrace keeps.
 */
export const verdictSpanIdOf = (runId: number, evaluator: string) =>
  createHash('sha256')
    .update(`loopfactory:verdict:${runId}:${evaluator}`)
    .digest('hex')
    .slice(0, 16)

/**
 * What LoopTrace is told the judge answered: its own label, or `abstain` when it could not tell. An abstention of a
 * judge that gives no probability has no score, so it counts in no average of the scorer's scores. LoopTrace
 * calibrates from the label alone (`judgeLabels`), so a score never changes a calibration.
 */
export const sentLabelOf = (verdict: Pick<SentVerdict, 'label' | 'judged'>) =>
  verdict.judged ? verdict.label : ABSTAIN_LABEL

const scoreOf = (verdict: SentVerdict) =>
  typeof verdict.passProbability === 'number'
    ? double(verdict.passProbability)
    : verdict.judged
      ? double(verdict.score)
      : null

const nano = (at: Date) => String(BigInt(at.getTime()) * 1_000_000n)

export function verdictToOtlp(runId: number, taskId: number, verdict: SentVerdict) {
  const session = sessionOf(taskId)
  const evaluator = judgeEvaluatorName(verdict.scorer, verdict.judge)
  const key = `eval.${evaluator}`
  const span = {
    traceId: traceIdOf(runId),
    spanId: verdictSpanIdOf(runId, evaluator),
    parentSpanId: spanIdOf(runId, 'root'),
    name: `${verdict.scorer}: ${sentLabelOf(verdict)}`,
    kind: 1 as const,
    startTimeUnixNano: nano(verdict.at),
    endTimeUnixNano: nano(verdict.at),
    attributes: attributes({
      [SESSION_ATTRIBUTE]: session,
      'gen_ai.conversation.id': session,
      'factory.task_id': taskId,
      [`${key}.label`]: sentLabelOf(verdict),
      [`${key}.score`]: scoreOf(verdict),
      [`${key}.explanation`]: redactSecrets(verdict.reason).slice(0, 2000),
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
