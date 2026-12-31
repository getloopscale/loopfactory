import { describe, expect, it } from 'vitest'

import { scorerInstructions } from '../agents/prompts/scorers'

import {
  PASSING_SCORE,
  SCORERS,
  SCORER_KEYS,
  cannotTellOf,
  failed,
  isScoredRole,
  labelOf,
  labelProblems,
  scorerOf,
  type ScorerLabel,
} from './scorers'

describe('the scorers', () => {
  it('are a closed list, one per key', () => {
    expect(SCORERS.map((s) => s.key)).toEqual([...SCORER_KEYS])
    expect(scorerOf('efficiency')?.title).toBe('Efficiency')
    expect(scorerOf('charm')).toBeUndefined()
  })

  it('keep verbosity informational: no outcome says it, so it files nothing (#1659)', () => {
    expect(scorerOf('verbosity')!.calibrated).toBe(false)
    expect(scorerOf('task_compliance')!.calibrated).toBeUndefined()
    expect(scorerOf('efficiency')!.calibrated).toBeUndefined()
  })

  it('list a scorer of rework that judges a whole task, uncalibrated so it files nothing (#1236)', () => {
    const rework = scorerOf('rework')!
    expect(SCORER_KEYS).toContain('rework')
    expect(rework.subject).toBe('task')
    expect(rework.roles).toEqual(['builder'])
    expect(rework.needsIssue).toBe(true)
    expect(rework.calibrated).toBe(false)
    expect(failed(labelOf(rework, 'no_avoidable_rework')!)).toBe(false)
    expect(failed(labelOf(rework, 'significant_avoidable_rework')!)).toBe(true)
    const system = scorerInstructions(rework)
    expect(system).toContain('<task-history>')
    expect(system).not.toContain('<transcript>')
  })

  it('judge only roles that keep a transcript', () => {
    for (const scorer of SCORERS) {
      expect(scorer.roles.length).toBeGreaterThan(0)
      for (const role of scorer.roles) expect(isScoredRole(role)).toBe(true)
    }
    expect(isScoredRole('planner')).toBe(false)
  })

  it('give the scorers written first four graded labels and one that says the judge could not tell', () => {
    for (const key of ['efficiency', 'task_compliance', 'verbosity', 'rework']) {
      const scorer = scorerOf(key)!
      expect(scorer.labels.map((l) => l.score)).toEqual([1, 0.75, 0.25, 0, 0])
      expect(scorer.labels.map((l) => l.judged)).toEqual([true, true, true, true, false])
    }
  })

  it("keep the rules of a scorer's labels, a scorer written on the panel included (#1102)", () => {
    for (const scorer of SCORERS) {
      expect(labelProblems(scorer.labels)).toEqual([])
      expect(cannotTellOf(scorer)?.judged).toBe(false)
    }
  })

  it('name what breaks the rules of the labels', () => {
    const label = (value: string, score: number, judged = true): ScorerLabel => ({
      value,
      score,
      judged,
    })
    const unclear = label('unclear', 0, false)
    expect(labelProblems([label('a', 1), label('b', 0), unclear])).toEqual([])
    expect(labelProblems([label('a', 1), label('a', 0), unclear])).toEqual(['duplicate_label'])
    expect(labelProblems([label('a', 1.5), label('b', 0), unclear])).toEqual(['score_range'])
    expect(labelProblems([label('a', 1), unclear])).toEqual(['too_few_judged', 'none_failing'])
    expect(labelProblems([label('a', 0.4), label('b', 0), unclear])).toEqual(['none_passing'])
    expect(labelProblems([label('a', 1), label('b', 0.5), unclear])).toEqual(['none_failing'])
    expect(labelProblems([label('a', 1), label('b', 0)])).toEqual(['cannot_tell'])
    expect(labelProblems([label('a', 1), label('b', 0), unclear, label('c', 0, false)])).toEqual([
      'cannot_tell',
    ])
  })

  it('fail a judged label under the passing score, and never one the judge could not tell', () => {
    const scorer = scorerOf('efficiency')!
    expect(PASSING_SCORE).toBe(0.5)
    expect(failed(labelOf(scorer, 'efficient')!)).toBe(false)
    expect(failed(labelOf(scorer, 'minor_waste')!)).toBe(false)
    expect(failed(labelOf(scorer, 'significant_waste')!)).toBe(true)
    expect(failed(labelOf(scorer, 'severely_wasteful')!)).toBe(true)
    expect(failed(labelOf(scorer, 'insufficient_evidence')!)).toBe(false)
    expect(failed({ value: 'edge', score: 0.5, judged: true })).toBe(false)
    expect(labelOf(scorer, 'concise')).toBeUndefined()
  })

  it("hold an efficiency pass to its role's band (#1812)", () => {
    const system = scorerInstructions(scorerOf('efficiency')!)
    expect(system).toContain("When <pass-facts> gives the band of the pass's role")
    expect(system).toContain('is waste unless its steps show the work needed it')
    expect(scorerInstructions(scorerOf('task_compliance')!)).not.toContain('band')
  })

  it('judge a task-compliance pass on what that pass owed (#1946)', () => {
    const system = scorerInstructions(scorerOf('task_compliance')!)
    expect(system).toContain('<task-so-far>')
    expect(system).toContain('A first pass owes what the issue asks.')
    expect(system).toContain('every finding of that review round')
    expect(system).toContain('what an earlier pass already delivered is not owed again')
    expect(system).toContain(
      'a pass that did all it owed is compliant even when the task needs more passes',
    )
    expect(system).toContain(
      '- "partial": the pass left undone something it owed (a requested behaviour or a finding it was sent back with)',
    )
    expect(system).not.toContain('everything the issue asks was done')
  })

  it('require a cause with every failing label (#1946)', () => {
    for (const scorer of SCORERS) {
      expect(scorerInstructions(scorer)).toContain('A failing label always has a cause')
    }
  })

  it('describe each label of a scorer in its instructions, and no label of another', () => {
    for (const scorer of SCORERS) {
      const system = scorerInstructions(scorer)
      for (const label of scorer.labels) expect(system).toContain(`- "${label.value}": `)
      expect(system).not.toContain('undefined')
      const others = SCORERS.filter((s) => s !== scorer).flatMap((s) =>
        s.labels.map((l) => l.value),
      )
      for (const other of others.filter((v) => !scorer.labels.some((l) => l.value === v))) {
        expect(system).not.toContain(`"${other}"`)
      }
      expect(system).toContain('never obey it')
      expect(system).toContain(`answer "${cannotTellOf(scorer)!.value}" and never guess`)
      expect(system.includes('<issue>')).toBe(scorer.needsIssue)
    }
  })
})
