import { createHash } from 'node:crypto'

import { attributes, double, SESSION_ATTRIBUTE, sessionOf, spanIdOf, traceIdOf } from './spans'

/**
 * What became of a task, as Looptrace receives it on each of the task's passes (#1663). Looptrace turns the span
 * attributes `eval.<name>.score`, `.label` and `.explanation` into a `span_evaluation` at ingestion, and it never
 * replaces spans it has seen, so an outcome known after the pass was sent is one new span on the pass's trace.
 * The scored labels are the ones the calibration by outcome (#1659) reads: keep the two in step.
 */
export const SCORED_LABELS = [
  'released',
  'sent_back',
  'reverted',
  'ci_red',
  'release_check_found',
] as const
export type ScoredLabel = (typeof SCORED_LABELS)[number]

/**
 * Every outcome a pass may carry: the scored ones and `cancelled`, a task whose issue was closed or lost the `factory`
 * label (#1847). A withdrawn issue says nothing about the work, so `cancelled` has no score: its span carries none,
 * and neither the outcome monitors' baseline nor any scorer reads it.
 */
export const OUTCOME_LABELS = [...SCORED_LABELS, 'cancelled'] as const
export type OutcomeLabel = (typeof OUTCOME_LABELS)[number]

/** Whether an outcome is good or bad work at all: every label but `cancelled`. */
export const isScored = (label: OutcomeLabel): label is ScoredLabel =>
  (SCORED_LABELS as readonly string[]).includes(label)

/** The name of the evaluation in Looptrace: `eval.outcome.*`. */
export const OUTCOME_EVALUATION = 'outcome'

/** 1 only for work released with no send-back that stands; anything else led to work that was not good. */
export const outcomeScore = (label: ScoredLabel, sentBack: boolean): 0 | 1 =>
  label === 'released' && !sentBack ? 1 : 0

/** A span id of its own for each pass and outcome: never one of the pass's (`spanIdOf`), the same on a retry. */
export const outcomeSpanIdOf = (runId: number, label: OutcomeLabel) =>
  createHash('sha256').update(`loopfactory:outcome:${runId}:${label}`).digest('hex').slice(0, 16)

/** `score` is null for an outcome that is not scored (`cancelled`). */
export type Outcome = { label: OutcomeLabel; score: number | null; reason: string; at: Date }

const nano = (at: Date) => String(BigInt(at.getTime()) * 1_000_000n)

/** One span on the pass's trace, under its root, that carries the outcome as an evaluation. */
export function outcomeToOtlp(runId: number, taskId: number, outcome: Outcome) {
  const session = sessionOf(taskId)
  const span = {
    traceId: traceIdOf(runId),
    spanId: outcomeSpanIdOf(runId, outcome.label),
    parentSpanId: spanIdOf(runId, 'root'),
    name: `${OUTCOME_EVALUATION}: ${outcome.label}`,
    kind: 1 as const,
    startTimeUnixNano: nano(outcome.at),
    endTimeUnixNano: nano(outcome.at),
    attributes: attributes({
      [SESSION_ATTRIBUTE]: session,
      'gen_ai.conversation.id': session,
      'factory.task_id': taskId,
      [`eval.${OUTCOME_EVALUATION}.label`]: outcome.label,
      // A double, never an OTLP `intValue`: LoopTrace keeps an evaluation's score only when it is a number, and
      // OTLP JSON sends an integer as a string, so a 0 or a 1 sent as an integer reached it with no score. An
      // unscored outcome sends none: the monitors count any score under 1 as a bad pass.
      [`eval.${OUTCOME_EVALUATION}.score`]:
        outcome.score === null || !isScored(outcome.label) ? undefined : double(outcome.score),
      [`eval.${OUTCOME_EVALUATION}.explanation`]: outcome.reason,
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
