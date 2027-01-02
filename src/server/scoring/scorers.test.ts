import { describe, expect, it } from 'vitest'

import { scorerInstructions } from '../agents/prompts/scorers'

import { SCORER_SPECS, instructionsFingerprint, modelScorerJudges } from './judge'
import {
  HISTORY_JUDGE,
  MODEL_SCORERS,
  PASSING_SCORE,
  RETIRED_SCORERS,
  SCORERS,
  SCORER_KEYS,
  cannotTellOf,
  computedFromHistory,
  failed,
  isScoredRole,
  judgedByModel,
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

  it('retire verbosity: no verdict, no calibration and no judge (#1947)', () => {
    expect(RETIRED_SCORERS).toEqual(['verbosity'])
    expect(scorerOf('verbosity')).toBeUndefined()
    expect(SCORER_KEYS as readonly string[]).not.toContain('verbosity')
    expect(Object.keys(SCORER_SPECS)).not.toContain('verbosity')
    expect(scorerOf('task_compliance')!.calibrated).toBeUndefined()
    expect(scorerOf('efficiency')!.calibrated).toBeUndefined()
  })

  it('list a scorer of rework that judges a whole task, computed from its history with no model (#1236, #1947)', () => {
    const rework = scorerOf('rework')!
    expect(SCORER_KEYS).toContain('rework')
    expect(rework.subject).toBe('task')
    expect(rework.roles).toEqual(['builder'])
    expect(rework.needsIssue).toBe(false)
    expect(rework.judge).toBe('history')
    // No calibration: its failures follow the mode as a calibrated judge's do.
    expect(rework.calibrated).toBeUndefined()
    expect(judgedByModel(rework)).toBe(false)
    expect(computedFromHistory('rework')).toBe(true)
    expect(computedFromHistory('efficiency')).toBe(false)
    expect(failed(labelOf(rework, 'no_avoidable_rework')!)).toBe(false)
    expect(failed(labelOf(rework, 'significant_avoidable_rework')!)).toBe(true)
  })

  it('give a model judge, instructions and a calibration only to the scorers a model judges (#1947)', () => {
    expect(MODEL_SCORERS.map((s) => s.key)).toEqual(['efficiency', 'task_compliance'])
    expect(Object.keys(SCORER_SPECS).sort()).toEqual(['efficiency', 'task_compliance'])
    const rework = scorerOf('rework')!
    expect(() => scorerInstructions(rework)).toThrow(/computed from history/)
    expect(() => modelScorerJudges(() => 'vendor/judge')('rework')).toThrow(/computed from history/)
    // Its fingerprint never changes with a model, so no run of it is ever stale.
    expect(instructionsFingerprint('rework', 'a/b')).toBe(instructionsFingerprint('rework', 'c/d'))
    expect(HISTORY_JUDGE).toBe('history')
  })

  it('judge only roles that keep a transcript', () => {
    for (const scorer of SCORERS) {
      expect(scorer.roles.length).toBeGreaterThan(0)
      for (const role of scorer.roles) expect(isScoredRole(role)).toBe(true)
    }
    expect(isScoredRole('planner')).toBe(false)
  })

  it('give the scorers written first four graded labels and one that says the judge could not tell', () => {
    for (const key of ['efficiency', 'task_compliance', 'rework']) {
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

  it('make an efficiency judge earn "efficient" from the steps, not assume it (#1706)', () => {
    const system = scorerInstructions(scorerOf('efficiency')!)
    expect(system).toContain('Do not start from "efficient"')
    expect(system).toContain('the same error coming back after the agent tried something')
    expect(system).toContain('a pass that ended with an error or never finished its work')
    expect(system).toContain(
      "A pass above its role's mean in cost or in steps is efficient only when your reason names the steps",
    )
    expect(system).toContain(
      '- "efficient": no waste worth naming, and any cost or steps above the role\'s mean explained by the steps',
    )
  })

  it('make a task-compliance judge find each item the pass owed in its change or its steps (#1706, #2041)', () => {
    const system = scorerInstructions(scorerOf('task_compliance')!)
    expect(system).toContain('Go through what the pass owed one item at a time')
    expect(system).toContain(
      'find the file and the lines of <change> that deliver it, or the step of the transcript that does',
    )
    expect(system).toContain('the end message is a claim to check, never evidence by itself')
    // What the evidence does not show is told apart from what it shows was left undone.
    expect(system).toContain('is not shown either way')
    expect(system).toContain(
      'When <change> says the change is not available, judge from the transcript alone and never take that for a pass that changed nothing',
    )
    expect(system).toContain("It is the change of this pass alone, never the task's final result.")
    expect(system).not.toContain('An item with no such step was left undone')
    expect(system).toContain(
      '- "fully_compliant": everything this pass owed was done, each item shown by its change or a step of the transcript, and nothing else',
    )
    // Nothing from after the pass is asked for: the outcome stays out of what the judge reads.
    expect(system).not.toContain('merged')
    expect(system).not.toContain('reverted')
  })

  it('leave the efficiency judge without the change of the pass (#2041)', () => {
    expect(scorerInstructions(scorerOf('efficiency')!)).not.toContain('<change>')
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

  it('require a cause with every failing label of a judged scorer (#1946)', () => {
    // `rework` has no judge since #1947: it is computed from history.
    for (const scorer of MODEL_SCORERS) {
      expect(scorerInstructions(scorer)).toContain('A failing label always has a cause')
    }
  })

  it('describe each label of a scorer in its instructions, and no label of another', () => {
    for (const scorer of MODEL_SCORERS) {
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
