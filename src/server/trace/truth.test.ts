import { describe, expect, it } from 'vitest'

import { outcomeSpanIdOf } from './outcome'
import { sessionOf, spanIdOf, traceIdOf } from './spans'
import { truthKey } from './truth-store'
import {
  UNSETTLED_LABEL,
  truthEvaluationOf,
  truthScoreOf,
  truthSpanIdOf,
  truthToOtlp,
} from './truth'
import { judgeEvaluatorName } from './evaluators'
import { verdictSpanIdOf } from './verdict'

const at = new Date('2026-12-28T10:00:00Z')
const later = new Date('2026-12-28T11:00:00Z')

const spanOf = (payload: ReturnType<typeof truthToOtlp>) =>
  payload.resourceSpans[0]!.scopeSpans[0]!.spans

const attrs = (span: ReturnType<typeof spanOf>[number]) =>
  Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]))

describe('truth span', () => {
  it("is one new span on the pass's trace, named for the scorer's truth", () => {
    const spans = spanOf(truthToOtlp(7, 42, { scorer: 'efficiency', label: 'efficient', at }))
    expect(spans).toHaveLength(1)
    const span = spans[0]!
    expect(span.traceId).toBe(traceIdOf(7))
    expect(span.parentSpanId).toBe(spanIdOf(7, 'root'))
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/)
    for (const seq of ['root', 0, 1, 2, 10] as const) expect(span.spanId).not.toBe(spanIdOf(7, seq))
    expect(span.spanId).not.toBe(outcomeSpanIdOf(7, 'released'))
    expect(span.spanId).not.toBe(
      verdictSpanIdOf(7, judgeEvaluatorName('efficiency', { judgeModel: 'm', fingerprint: 'f' })),
    )
    expect(span.startTimeUnixNano).toBe(String(BigInt(at.getTime()) * 1_000_000n))
    expect(attrs(span)).toMatchObject({
      'session.id': sessionOf(42),
      'eval.truth_efficiency.label': 'efficient',
      'eval.truth_efficiency.score': 1,
    })
    expect(truthEvaluationOf('task_compliance')).toBe('truth_task_compliance')
  })

  it('scores a label 1 when the scorer counts it as a pass and 0 when it counts it as a fail', () => {
    expect(truthScoreOf('efficiency', 'efficient')).toBe(1)
    expect(truthScoreOf('efficiency', 'minor_waste')).toBe(1)
    expect(truthScoreOf('efficiency', 'severely_wasteful')).toBe(0)
    expect(truthScoreOf('task_compliance', 'fully_compliant')).toBe(1)
    expect(truthScoreOf('task_compliance', 'non_compliant')).toBe(0)
    const [failed] = spanOf(
      truthToOtlp(7, 42, { scorer: 'task_compliance', label: 'non_compliant', at }),
    )
    expect(attrs(failed!)['eval.truth_task_compliance.score']).toBe(0)
  })

  it('sends a label that was withdrawn as unsettled, with no score, so it counts as neither', () => {
    expect(truthScoreOf('efficiency', UNSETTLED_LABEL)).toBeNull()
    expect(truthScoreOf('efficiency', 'insufficient_evidence')).toBeNull()
    const [span] = spanOf(truthToOtlp(7, 42, { scorer: 'efficiency', label: UNSETTLED_LABEL, at }))
    expect(attrs(span!)['eval.truth_efficiency.label']).toBe('unsettled')
    expect(attrs(span!)).not.toHaveProperty('eval.truth_efficiency.score')
  })

  it('has one span id per pass, scorer, label and time: the same on a retry, a new one for each change', () => {
    const first = truthSpanIdOf(7, 'efficiency', 'efficient', at)
    expect(truthSpanIdOf(7, 'efficiency', 'efficient', new Date(at))).toBe(first)
    expect(truthSpanIdOf(7, 'efficiency', 'severely_wasteful', at)).not.toBe(first)
    expect(truthSpanIdOf(7, 'task_compliance', 'efficient', at)).not.toBe(first)
    expect(truthSpanIdOf(8, 'efficiency', 'efficient', at)).not.toBe(first)
    // A label that comes back after a change is a new span, later than the one it replaced.
    expect(truthSpanIdOf(7, 'efficiency', 'efficient', later)).not.toBe(first)
    expect(truthKey({ runId: 7, scorer: 'efficiency', label: 'efficient', at })).toBe(
      `truth-7-efficiency-efficient-${at.getTime()}`,
    )
  })
})
