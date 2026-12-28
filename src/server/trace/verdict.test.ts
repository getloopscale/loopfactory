import { describe, expect, it } from 'vitest'

import { outcomeSpanIdOf } from './outcome'
import { sessionOf, spanIdOf, traceIdOf } from './spans'
import { verdictKey } from './verdict-store'
import { ABSTAIN_LABEL, verdictSpanIdOf, verdictToOtlp } from './verdict'

const at = new Date('2026-12-28T10:00:00Z')

const spanOf = (payload: ReturnType<typeof verdictToOtlp>) =>
  payload.resourceSpans[0]!.scopeSpans[0]!.spans

const attrs = (span: ReturnType<typeof spanOf>[number]) =>
  Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]))

describe('verdict span', () => {
  it("is one new span on the judged pass's trace, named after the scorer", () => {
    const spans = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'task_compliance',
        label: 'partial',
        score: 0.25,
        judged: true,
        reason: 'did half of it',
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
      'eval.task_compliance.label': 'partial',
      'eval.task_compliance.score': 0.25,
      'eval.task_compliance.explanation': 'did half of it',
    })
  })

  it('sends a judge that could not tell as abstain, with no score', () => {
    const [span] = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'efficiency',
        label: 'insufficient_evidence',
        score: 0,
        judged: false,
        reason: 'the transcript was cut',
        at,
      }),
    )
    expect(attrs(span!)['eval.efficiency.label']).toBe(ABSTAIN_LABEL)
    expect(ABSTAIN_LABEL).toBe('abstain')
    expect(attrs(span!)).not.toHaveProperty('eval.efficiency.score')
  })

  it('keeps a secret the judge quoted out of the explanation', () => {
    const [span] = spanOf(
      verdictToOtlp(7, 42, {
        scorer: 'efficiency',
        label: 'efficient',
        score: 1,
        judged: true,
        reason: 'it printed ghp_abcdefghijklmnopqrstuvwxyz0123456789 once',
        at,
      }),
    )
    expect(String(attrs(span!)['eval.efficiency.explanation'])).not.toContain(
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    )
  })

  it('has one span id per pass and scorer, the same on a retry, and one queue key per verdict', () => {
    expect(verdictSpanIdOf(7, 'efficiency')).toBe(verdictSpanIdOf(7, 'efficiency'))
    expect(verdictSpanIdOf(7, 'efficiency')).not.toBe(verdictSpanIdOf(7, 'verbosity'))
    expect(verdictSpanIdOf(8, 'efficiency')).not.toBe(verdictSpanIdOf(7, 'efficiency'))
    expect(verdictKey(31)).toBe('verdict-31')
  })
})
