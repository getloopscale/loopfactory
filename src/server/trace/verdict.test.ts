import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { judgeEvaluatorName } from './evaluators'
import { outcomeSpanIdOf } from './outcome'
import { sessionOf, spanIdOf, traceIdOf } from './spans'
import { verdictKey } from './verdict-store'
import { ABSTAIN_LABEL, verdictSpanIdOf, verdictToOtlp } from './verdict'

const at = new Date('2026-12-28T10:00:00Z')
const judge = { judgeModel: 'anthropic/claude-haiku-5.5', fingerprint: 'a1b2c3d4e5f60718' }
const compliance = judgeEvaluatorName('task_compliance', judge)
const efficiency = judgeEvaluatorName('efficiency', judge)

const spanOf = (payload: ReturnType<typeof verdictToOtlp>) =>
  payload.resourceSpans[0]!.scopeSpans[0]!.spans

const attrs = (span: ReturnType<typeof spanOf>[number]) =>
  Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]))

describe('verdict span', () => {
  it("is one new span on the judged pass's trace, under the evaluator of the judge that gave it", () => {
    const spans = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'task_compliance',
        label: 'partial',
        score: 0.25,
        judged: true,
        reason: 'did half of it',
        judge,
        at,
      }),
    )
    expect(spans).toHaveLength(1)
    const span = spans[0]!
    expect(span.traceId).toBe(traceIdOf(7))
    expect(span.parentSpanId).toBe(spanIdOf(7, 'root'))
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/)
    for (const seq of ['root', 0, 1, 2, 10] as const) expect(span.spanId).not.toBe(spanIdOf(7, seq))
    expect(span.spanId).not.toBe(outcomeSpanIdOf(7, 'released'))
    expect(attrs(span)).toMatchObject({
      'session.id': sessionOf(42),
      [`eval.${compliance}.label`]: 'partial',
      [`eval.${compliance}.score`]: 0.25,
      [`eval.${compliance}.explanation`]: 'did half of it',
    })
    // A double, as the outcome and the truth are sent.
    expect(span.attributes.find((a) => a.key === `eval.${compliance}.score`)?.value).toEqual({
      doubleValue: 0.25,
    })
    // No longer under the scorer's name, which every judge of the scorer shared.
    expect(attrs(span)).not.toHaveProperty('eval.task_compliance.label')
  })

  it('sends a judge that could not tell as abstain, with no score', () => {
    const [span] = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'efficiency',
        label: 'insufficient_evidence',
        score: 0,
        judged: false,
        reason: 'the transcript was cut',
        judge,
        at,
      }),
    )
    expect(attrs(span!)[`eval.${efficiency}.label`]).toBe(ABSTAIN_LABEL)
    expect(ABSTAIN_LABEL).toBe('abstain')
    expect(attrs(span!)).not.toHaveProperty(`eval.${efficiency}.score`)
  })

  it('carries the passing probability as the score, as a double, when the judge gives one', () => {
    const [span] = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'efficiency',
        label: 'minor_waste',
        score: 0.75,
        passProbability: 0.96,
        judged: true,
        reason: 'Decisions chose "minor_waste"',
        judge,
        at,
      }),
    )
    expect(span!.attributes.find((a) => a.key === `eval.${efficiency}.score`)?.value).toEqual({
      doubleValue: 0.96,
    })
    // The label is still the one LoopTrace calibrates from.
    expect(attrs(span!)[`eval.${efficiency}.label`]).toBe('minor_waste')
  })

  it('keeps the passing probability of a judge that could not tell, so a threshold can be calibrated on it', () => {
    const [span] = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'efficiency',
        label: 'insufficient_evidence',
        score: 0,
        passProbability: 0.93,
        judged: false,
        reason: 'inside the abstention band',
        judge,
        at,
      }),
    )
    expect(attrs(span!)[`eval.${efficiency}.label`]).toBe(ABSTAIN_LABEL)
    expect(span!.attributes.find((a) => a.key === `eval.${efficiency}.score`)?.value).toEqual({
      doubleValue: 0.93,
    })
  })

  it('keeps a secret the judge quoted out of the explanation', () => {
    const [span] = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'efficiency',
        label: 'efficient',
        score: 1,
        judged: true,
        reason: 'it printed ghp_abcdefghijklmnopqrstuvwxyz0123456789 once',
        judge,
        at,
      }),
    )
    expect(String(attrs(span!)[`eval.${efficiency}.explanation`])).not.toContain(
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    )
  })

  it('has one span id per pass and evaluator, the same on a retry, and one queue key per verdict', () => {
    expect(verdictSpanIdOf(7, efficiency)).toBe(verdictSpanIdOf(7, efficiency))
    expect(verdictSpanIdOf(7, efficiency)).not.toBe(
      verdictSpanIdOf(7, judgeEvaluatorName('verbosity', judge)),
    )
    expect(verdictSpanIdOf(7, efficiency)).not.toBe(
      verdictSpanIdOf(7, judgeEvaluatorName('efficiency', { ...judge, judgeModel: 'other' })),
    )
    expect(verdictSpanIdOf(8, efficiency)).not.toBe(verdictSpanIdOf(7, efficiency))
    expect(verdictKey(31)).toBe('verdict-31')
  })

  it('has a span id the naming by scorer never gave, so LoopTrace takes a verdict sent again as a new span', () => {
    // The id a verdict's span had while it was sent as `eval.<scorer>.*`: LoopTrace drops a span id it has seen.
    const byScorer = (runId: number, scorer: string) =>
      createHash('sha256')
        .update(`loopfactory:verdict:${runId}:${scorer}`)
        .digest('hex')
        .slice(0, 16)
    const [span] = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'efficiency',
        label: 'efficient',
        score: 1,
        judged: true,
        reason: 'fine',
        judge,
        at,
      }),
    )
    expect(span!.spanId).toBe(verdictSpanIdOf(7, efficiency))
    expect(span!.spanId).not.toBe(byScorer(7, 'efficiency'))
  })
})
