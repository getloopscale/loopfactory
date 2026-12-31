import { describe, expect, it } from 'vitest'

import { parseVerdict } from './answer'
import { failed, scorerOf } from './scorers'

const scorer = scorerOf('efficiency')!

describe('parseVerdict', () => {
  it('reads the label, the reason and the cause', () => {
    expect(
      parseVerdict(
        scorer,
        '{"label":"significant_waste","reason":"Read a.ts five times [3][9].","cause":"No rule against it."}',
      ),
    ).toEqual({
      label: { value: 'significant_waste', score: 0.25, judged: true },
      reason: 'Read a.ts five times [3][9].',
      cause: 'No rule against it.',
    })
  })

  it('takes the last object that reads, and an empty cause as none', () => {
    const answer =
      'First {"label":"efficient","reason":"a"} then {"label":"minor_waste","reason":" b ","cause":" "}'
    expect(parseVerdict(scorer, answer)).toEqual({
      label: { value: 'minor_waste', score: 0.75, judged: true },
      reason: 'b',
      cause: null,
    })
  })

  it('refuses a label outside the scorer, a missing reason and what is not JSON', () => {
    expect(parseVerdict(scorer, '{"label":"concise","reason":"x"}')).toBeUndefined()
    expect(parseVerdict(scorer, '{"label":"efficient","reason":""}')).toBeUndefined()
    expect(parseVerdict(scorer, '{"label":"efficient"}')).toBeUndefined()
    expect(parseVerdict(scorer, '{"label":7,"reason":"x"}')).toBeUndefined()
    expect(parseVerdict(scorer, 'It was efficient.')).toBeUndefined()
    expect(parseVerdict(scorer, '{label: efficient}')).toBeUndefined()
  })

  it('falls back to an earlier object when the last one does not read', () => {
    expect(
      parseVerdict(scorer, '{"label":"efficient","reason":"ok"} {"label":"nope","reason":"x"}')
        ?.label.value,
    ).toBe('efficient')
  })

  it('cuts a long reason and a long cause', () => {
    const answer = JSON.stringify({
      label: 'efficient',
      reason: 'r'.repeat(900),
      cause: 'c'.repeat(900),
    })
    const parsed = parseVerdict(scorer, answer)!
    expect(parsed.reason).toHaveLength(600)
    expect(parsed.cause).toHaveLength(300)
  })
})

describe('parseVerdict of the rework scorer (#1236)', () => {
  const rework = scorerOf('rework')!

  it('fails a task whose review raised the same finding in two rounds', () => {
    const answer =
      '{"label":"significant_avoidable_rework","reason":"The missing test of parse() is raised in [review 1] and again in [review 2].","cause":"The builder does not check that a finding is fixed before ending."}'
    const parsed = parseVerdict(rework, answer)!
    expect(parsed.label.value).toBe('significant_avoidable_rework')
    expect(failed(parsed.label)).toBe(true)
  })

  it('does not fail a task approved in its first round', () => {
    const answer =
      '{"label":"no_avoidable_rework","reason":"[review 1] approved with no findings.","cause":""}'
    const parsed = parseVerdict(rework, answer)!
    expect(parsed.label.value).toBe('no_avoidable_rework')
    expect(failed(parsed.label)).toBe(false)
    expect(parseVerdict(rework, '{"label":"efficient","reason":"x"}')).toBeUndefined()
  })
})

describe('parseVerdict of a failed verdict (#1946)', () => {
  const compliance = scorerOf('task_compliance')!

  it('refuses a failed verdict with no cause, so it is recorded as an error (#1946)', () => {
    expect(
      parseVerdict(compliance, '{"label":"partial","reason":"Left out the test [4]."}'),
    ).toBeUndefined()
    expect(
      parseVerdict(
        compliance,
        '{"label":"non_compliant","reason":"Did another thing [2].","cause":" "}',
      ),
    ).toBeUndefined()
    expect(
      parseVerdict(scorer, '{"label":"severely_wasteful","reason":"Looped [3].","cause":""}'),
    ).toBeUndefined()
    expect(
      parseVerdict(
        compliance,
        '{"label":"partial","reason":"Left out the test [4].","cause":"It ends before the tests."}',
      )?.cause,
    ).toBe('It ends before the tests.')
  })

  it('reads a passing verdict or one that could not tell without a cause', () => {
    expect(
      parseVerdict(compliance, '{"label":"minor_deviation","reason":"A small extra [5]."}')?.cause,
    ).toBeNull()
    expect(
      parseVerdict(compliance, '{"label":"insufficient_evidence","reason":"Two steps only."}')
        ?.label.value,
    ).toBe('insufficient_evidence')
  })

  it('passes a rework that answered every finding of the review that sent it back (#1946)', () => {
    const parsed = parseVerdict(
      compliance,
      '{"label":"fully_compliant","reason":"<task-so-far> shows the first pass built the feature and the review asked for two fixes; [3] and [7] make both.","cause":""}',
    )!
    expect(parsed.label.value).toBe('fully_compliant')
    expect(failed(parsed.label)).toBe(false)
  })
})
