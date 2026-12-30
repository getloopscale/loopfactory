import { describe, expect, it } from 'vitest'

import { CHECKS_FEEDBACK_OPENING } from '../factory/ci-wait'

import {
  OUTCOME_LABELS,
  outcomeScore,
  outcomeSpanIdOf,
  outcomeToOtlp,
  SCORED_LABELS,
} from './outcome'
import { outcomeKey, outcomesOf } from './outcome-store'
import { sessionOf, spanIdOf, traceIdOf } from './spans'

const at = new Date('2026-12-28T10:00:00Z')

const spanOf = (payload: ReturnType<typeof outcomeToOtlp>) =>
  payload.resourceSpans[0]!.scopeSpans[0]!.spans

const attrs = (span: ReturnType<typeof spanOf>[number]) =>
  Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]))

describe('outcome span', () => {
  it('the outcome span is new and on the pass trace', () => {
    const spans = spanOf(
      outcomeToOtlp(7, 42, {
        label: 'released',
        score: 1,
        reason: 'released with no send-back',
        at,
      }),
    )
    expect(spans).toHaveLength(1)
    const span = spans[0]!
    expect(span.traceId).toBe(traceIdOf(7))
    expect(span.parentSpanId).toBe(spanIdOf(7, 'root'))
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(span.spanId).not.toBe(spanIdOf(7, 'root'))
    for (const seq of [0, 1, 2, 10, 100]) expect(span.spanId).not.toBe(spanIdOf(7, seq))
    expect(span.startTimeUnixNano).toBe(String(at.getTime()) + '000000')
    expect(attrs(span)).toMatchObject({
      'session.id': sessionOf(42),
      'eval.outcome.label': 'released',
      'eval.outcome.score': 1,
      'eval.outcome.explanation': 'released with no send-back',
    })
  })

  it('sends the score as an OTLP double, since LoopTrace drops a score that arrives as an integer string', () => {
    for (const score of [0, 1]) {
      const [span] = spanOf(outcomeToOtlp(7, 42, { label: 'sent_back', score, reason: 'r', at }))
      expect(span!.attributes.find((a) => a.key === 'eval.outcome.score')?.value).toEqual({
        doubleValue: score,
      })
    }
  })

  it('the cancelled span carries a label and an explanation and no score', () => {
    const [span] = spanOf(
      outcomeToOtlp(7, 42, {
        label: 'cancelled',
        score: null,
        reason: 'cancelled: the issue was closed',
        at,
      }),
    )
    expect(attrs(span!)).toMatchObject({
      'eval.outcome.label': 'cancelled',
      'eval.outcome.explanation': 'cancelled: the issue was closed',
    })
    expect(span!.attributes.map((a) => a.key)).not.toContain('eval.outcome.score')
    // A score a caller passes anyway never reaches LoopTrace for an unscored label.
    const [scored] = spanOf(
      outcomeToOtlp(7, 42, { label: 'cancelled', score: 0, reason: 'cancelled', at }),
    )
    expect(scored!.attributes.map((a) => a.key)).not.toContain('eval.outcome.score')
  })

  it('has one span id per pass and outcome, the same on a retry', () => {
    const ids = OUTCOME_LABELS.map((l) => outcomeSpanIdOf(7, l))
    expect(new Set(ids).size).toBe(OUTCOME_LABELS.length)
    expect(outcomeSpanIdOf(7, 'released')).toBe(outcomeSpanIdOf(7, 'released'))
    expect(outcomeSpanIdOf(8, 'released')).not.toBe(outcomeSpanIdOf(7, 'released'))
    expect(outcomeKey(7, 'sent_back')).toBe('outcome-7-sent_back')
  })

  it('scores 1 only a release with no send-back', () => {
    expect(outcomeScore('released', false)).toBe(1)
    expect(outcomeScore('released', true)).toBe(0)
    for (const label of SCORED_LABELS.filter((l) => l !== 'released')) {
      expect(outcomeScore(label, false)).toBe(0)
    }
  })
})

describe('outcomesOf', () => {
  const t = (h: number) => new Date(Date.UTC(2026, 11, 28, h))
  const since = t(0)

  it('reads a task whose last stage is cancelled as cancelled, with the reason of its cancelled event and no score', () => {
    const out = outcomesOf(
      [
        { taskId: 1, stage: 'intake', detail: null, at: t(1) },
        {
          taskId: 1,
          stage: 'cancelled',
          detail: { reason: 'the issue was closed', by: 'owner' },
          at: t(4),
        },
      ],
      since,
    )
    expect(out).toEqual([
      {
        taskId: 1,
        label: 'cancelled',
        score: null,
        reason: 'cancelled: the issue was closed',
        at: t(4),
      },
    ])
  })

  it('settles nothing cancelled for a task that started over and was released, only its release', () => {
    const out = outcomesOf(
      [
        { taskId: 1, stage: 'intake', detail: null, at: t(1) },
        { taskId: 1, stage: 'cancelled', detail: { reason: 'closed' }, at: t(2) },
        { taskId: 1, stage: 'intake', detail: { reason: 'labelled again', by: 'owner' }, at: t(3) },
        { taskId: 1, stage: 'released', detail: null, at: t(5) },
      ],
      since,
    )
    expect(out).toEqual([
      { taskId: 1, label: 'released', score: 1, reason: 'released with no send-back', at: t(5) },
    ])
  })

  it('settles nothing cancelled for a task that started over and is still working', () => {
    const out = outcomesOf(
      [
        { taskId: 1, stage: 'cancelled', detail: { reason: 'closed' }, at: t(2) },
        { taskId: 1, stage: 'intake', detail: { reason: 'labelled again' }, at: t(3) },
      ],
      since,
    )
    expect(out).toEqual([])
  })

  it('reads a release with no send-back as released, scored 1', () => {
    const out = outcomesOf(
      [
        { taskId: 1, stage: 'intake', detail: null, at: t(1) },
        { taskId: 1, stage: 'released', detail: { mergeSha: 'abc' }, at: t(3) },
      ],
      since,
    )
    expect(out).toEqual([
      { taskId: 1, label: 'released', score: 1, reason: 'released with no send-back', at: t(3) },
    ])
  })

  it('reads a send-back that stands as sent_back, and the release after it scores 0', () => {
    const out = outcomesOf(
      [
        { taskId: 1, stage: 'released', detail: null, at: t(5) },
        {
          taskId: 1,
          stage: 'intake',
          detail: { decision: 'request_changes', note: 'fix it' },
          at: t(2),
        },
        {
          taskId: 1,
          stage: 'intake',
          detail: { decision: 'request_changes', withdrawn: true },
          at: t(3),
        },
      ],
      since,
    )
    expect(out).toEqual([
      { taskId: 1, label: 'sent_back', score: 0, reason: 'sent back: fix it', at: t(2) },
      { taskId: 1, label: 'released', score: 0, reason: 'released after 1 send-back', at: t(5) },
    ])
  })

  it('leaves out what settled before the window, and counts its send-backs', () => {
    const out = outcomesOf(
      [
        { taskId: 1, stage: 'intake', detail: { decision: 'request_changes' }, at: new Date(0) },
        { taskId: 1, stage: 'released', detail: null, at: t(1) },
      ],
      since,
    )
    expect(out.map((o) => [o.label, o.score])).toEqual([['released', 0]])
  })

  it('reads an automatic send-back for failed required checks as ci_red too, naming the checks', () => {
    const note = `${CHECKS_FEEDBACK_OPENING}abc1234, so the pull request was not merged. Fix what they report:\n- test: https://ci/1\n- lint: https://ci/2\n\ntest:\n~~~~text\nboom\n~~~~`
    const out = outcomesOf(
      [
        {
          taskId: 1,
          stage: 'intake',
          detail: { decision: 'request_changes', note, automatic: true },
          at: t(2),
        },
      ],
      since,
    )
    expect(out.map((o) => [o.label, o.score, o.reason])).toEqual([
      ['sent_back', 0, `sent back: ${note}`],
      ['ci_red', 0, 'required checks failed: test, lint'],
    ])
  })

  it('reads a ci_red handoff as ci_red, and a send-back of a person as no ci_red', () => {
    const out = outcomesOf(
      [
        {
          taskId: 1,
          stage: 'intake',
          detail: { decision: 'request_changes', note: `${CHECKS_FEEDBACK_OPENING}abc` },
          at: t(1),
        },
        {
          taskId: 1,
          stage: 'handoff',
          detail: {
            cause: 'ci_red',
            reason: 'the required checks still fail after 3 automatic runs: test\n\nquote',
          },
          at: t(2),
        },
        { taskId: 1, stage: 'handoff', detail: { cause: 'pull_conflict', reason: 'x' }, at: t(3) },
      ],
      since,
    )
    expect(out.map((o) => [o.label, o.reason])).toEqual([
      ['sent_back', `sent back: ${CHECKS_FEEDBACK_OPENING}abc`],
      [
        'ci_red',
        'required checks failed: the required checks still fail after 3 automatic runs: test',
      ],
    ])
  })
})
