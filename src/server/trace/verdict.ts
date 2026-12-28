import { createHash } from 'node:crypto'

import { redactSecrets } from '../factory/transcript'

import { attributes, double, SESSION_ATTRIBUTE, sessionOf, spanIdOf, traceIdOf } from './spans'

/**
 * A scorer's verdict on a pass, as LoopTrace receives it (#1670): one new span on the judged pass's trace that
 * carries `eval.<scorer>.label`, `.score` and `.explanation`. LoopTrace turns those attributes into a
 * `span_evaluation` named after the scorer, the rows it calibrates an evaluator of that name from. It never
 * replaces a span it has seen, so a verdict is a span of its own, never a resend of the pass.
 */

/** The label LoopTrace reads as a judge that could not tell (`ABSTAIN_LABEL` in loop-trace #74). */
export const ABSTAIN_LABEL = 'abstain'

export type SentVerdict = {
  scorer: string
  /** The label the judge answered. */
  label: string
  score: number | null
  /** False for the label that says the judge could not tell. */
  judged: boolean
  reason: string
  at: Date
}

/** A span id of its own for each pass and scorer: never one of the pass's, the same on a retry. */
export const verdictSpanIdOf = (runId: number, scorer: string) =>
  createHash('sha256').update(`loopfactory:verdict:${runId}:${scorer}`).digest('hex').slice(0, 16)

/**
 * What LoopTrace is told the judge answered: its own label, or `abstain` when it could not tell. An abstention has
 * no score, so it counts in no average of the scorer's scores.
 */
export const sentLabelOf = (verdict: Pick<SentVerdict, 'label' | 'judged'>) =>
  verdict.judged ? verdict.label : ABSTAIN_LABEL

const nano = (at: Date) => String(BigInt(at.getTime()) * 1_000_000n)

export function verdictToOtlp(runId: number, taskId: number, verdict: SentVerdict) {
  const session = sessionOf(taskId)
  const key = `eval.${verdict.scorer}`
  const span = {
    traceId: traceIdOf(runId),
    spanId: verdictSpanIdOf(runId, verdict.scorer),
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
      [`${key}.score`]: verdict.judged ? double(verdict.score) : null,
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
