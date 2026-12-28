import { describe, expect, it } from 'vitest'

import {
  FAILURES_AGE_MS,
  FAILURES_DUE,
  PROPOSAL_MAX,
  TRIAL_REPEAT_MS,
  backfillPreview,
  decideGroups,
  pairKey,
  pairsToJudge,
  proposalMode,
  proposalSignature,
  sampleRate,
  sampled,
  type GroupFacts,
  type OpenFailure,
} from './decide'
import { SCORERS } from './scorers'

/** The scorers written by hand first: a scorer added later, on the panel included (#1102), changes none of these. */
const FIRST = SCORERS.filter((s) => ['efficiency', 'task_compliance', 'verbosity'].includes(s.key))

const NOW = new Date('2026-11-30T12:00:00Z')
const ago = (ms: number) => new Date(NOW.getTime() - ms)
const HOUR = 60 * 60_000

const failures = (n: number, at: Date = ago(HOUR), from = 1): OpenFailure[] =>
  Array.from({ length: n }, (_, i) => ({ id: from + i, scorer: 'efficiency', role: 'builder', at }))

describe('sampleRate', () => {
  it('is 10 unless the setting says otherwise', () => {
    expect(sampleRate({})).toBe(10)
    expect(sampleRate({ FACTORY_SCORER_SAMPLE: '' })).toBe(10)
    expect(sampleRate({ FACTORY_SCORER_SAMPLE: '0' })).toBe(0)
    expect(sampleRate({ FACTORY_SCORER_SAMPLE: '100' })).toBe(100)
  })

  it('refuses what is not a whole percentage', () => {
    for (const bad of ['101', '-1', '2.5', 'ten']) {
      expect(() => sampleRate({ FACTORY_SCORER_SAMPLE: bad })).toThrow(/FACTORY_SCORER_SAMPLE/)
    }
  })
})

describe('sampled', () => {
  it('takes nothing at 0 and everything at 100', () => {
    expect(sampled(1, 'efficiency', 0)).toBe(false)
    expect(sampled(1, 'efficiency', -5)).toBe(false)
    expect(sampled(1, 'efficiency', 100)).toBe(true)
  })

  it('answers the same for the same pass and scorer, and near the rate over many', () => {
    const picks = Array.from({ length: 5000 }, (_, i) => sampled(i, 'efficiency', 10))
    expect(picks).toEqual(Array.from({ length: 5000 }, (_, i) => sampled(i, 'efficiency', 10)))
    const share = picks.filter(Boolean).length / picks.length
    expect(share).toBeGreaterThan(0.08)
    expect(share).toBeLessThan(0.12)
  })

  it('picks for each scorer on its own', () => {
    const differ = Array.from({ length: 200 }, (_, i) => i).filter(
      (i) => sampled(i, 'efficiency', 50) !== sampled(i, 'verbosity', 50),
    )
    expect(differ.length).toBeGreaterThan(50)
  })

  it('keeps a pass picked at a lower rate when the rate rises', () => {
    for (let i = 0; i < 500; i++) {
      if (sampled(i, 'efficiency', 10)) expect(sampled(i, 'efficiency', 30)).toBe(true)
    }
  })
})

describe('pairsToJudge', () => {
  it('pairs a pass with each scorer of its role, and skips what was judged', () => {
    const passes = [
      { runId: 2, role: 'reviewer' as const },
      { runId: 1, role: 'builder' as const },
    ]
    const pairs = pairsToJudge(passes, FIRST, new Set([pairKey(1, 'verbosity')]), () => 100)
    expect(pairs).toEqual([
      { runId: 2, role: 'reviewer', scorer: 'verbosity' },
      { runId: 1, role: 'builder', scorer: 'efficiency' },
      { runId: 1, role: 'builder', scorer: 'task_compliance' },
    ])
  })

  it('takes nothing at rate 0', () => {
    const passes = Array.from({ length: 9 }, (_, i) => ({ runId: i, role: 'builder' as const }))
    expect(pairsToJudge(passes, FIRST, new Set(), () => 100)).toHaveLength(27)
    expect(pairsToJudge(passes, FIRST, new Set(), () => 0)).toEqual([])
  })

  it('asks each scorer for its own rate, so one at 0 gets no pair', () => {
    const passes = Array.from({ length: 4 }, (_, i) => ({ runId: i, role: 'builder' as const }))
    const pairs = pairsToJudge(passes, FIRST, new Set(), (key) => (key === 'verbosity' ? 0 : 100))
    expect(pairs.map((p) => p.scorer).sort()).toEqual([
      ...Array<string>(4).fill('efficiency'),
      ...Array<string>(4).fill('task_compliance'),
    ])
  })
})

describe('decideGroups', () => {
  it('proposes at once for enough failures, oldest first, at most the listed maximum', () => {
    const [decision] = decideGroups(failures(FAILURES_DUE).reverse(), [], 'auto', NOW)
    expect(decision).toEqual({
      action: 'propose',
      scorer: 'efficiency',
      role: 'builder',
      verdictIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      mode: 'auto',
    })
    const [many] = decideGroups(failures(40), [], 'auto', NOW)
    expect(many).toMatchObject({ action: 'propose' })
    expect((many as { verdictIds: number[] }).verdictIds).toHaveLength(PROPOSAL_MAX)
  })

  it('waits with fewer, unless three of them waited a week', () => {
    expect(decideGroups(failures(FAILURES_DUE - 1), [], 'auto', NOW)).toEqual([
      { action: 'wait', scorer: 'efficiency', role: 'builder', reason: 'too_few' },
    ])
    const old = [...failures(2), ...failures(1, ago(FAILURES_AGE_MS), 3)]
    expect(decideGroups(old, [], 'auto', NOW)[0]).toMatchObject({ action: 'propose' })
    const almost = [...failures(2), ...failures(1, ago(FAILURES_AGE_MS - 1), 3)]
    expect(decideGroups(almost, [], 'auto', NOW)[0]).toMatchObject({ reason: 'too_few' })
    expect(decideGroups(failures(2, ago(FAILURES_AGE_MS * 2)), [], 'auto', NOW)[0]).toMatchObject({
      reason: 'too_few',
    })
  })

  it('decides each scorer and role on its own', () => {
    const mixed: OpenFailure[] = [
      ...failures(FAILURES_DUE),
      { id: 99, scorer: 'verbosity', role: 'reviewer', at: ago(HOUR) },
    ]
    expect(decideGroups(mixed, [], 'auto', NOW).map((d) => d.action)).toEqual(['propose', 'wait'])
  })

  it('waits while the last issue of the group is open or was not read', () => {
    const fact = (openIssue: GroupFacts['openIssue']): GroupFacts[] => [
      { scorer: 'efficiency', role: 'builder', openIssue, lastTrialAt: null },
    ]
    const due = failures(FAILURES_DUE)
    expect(decideGroups(due, fact({ number: 7 }), 'auto', NOW)[0]).toMatchObject({
      reason: 'issue_open',
    })
    expect(decideGroups(due, fact('unread'), 'auto', NOW)[0]).toMatchObject({
      reason: 'issue_unread',
    })
    expect(decideGroups(due, fact(null), 'auto', NOW)[0]).toMatchObject({ action: 'propose' })
    const other: GroupFacts[] = [
      { scorer: 'verbosity', role: 'builder', openIssue: { number: 7 }, lastTrialAt: null },
      { scorer: 'efficiency', role: 'merger', openIssue: { number: 8 }, lastTrialAt: null },
    ]
    expect(decideGroups(due, other, 'auto', NOW)[0]).toMatchObject({ action: 'propose' })
  })

  it('records a trial proposal once a week for a group, and never holds auto back for it', () => {
    const fact = (lastTrialAt: Date): GroupFacts[] => [
      { scorer: 'efficiency', role: 'builder', openIssue: null, lastTrialAt },
    ]
    const due = failures(FAILURES_DUE)
    expect(decideGroups(due, fact(ago(TRIAL_REPEAT_MS - 1)), 'trial', NOW)[0]).toMatchObject({
      reason: 'trial_recorded',
    })
    expect(decideGroups(due, fact(ago(TRIAL_REPEAT_MS)), 'trial', NOW)[0]).toMatchObject({
      action: 'propose',
    })
    expect(decideGroups(due, fact(ago(HOUR)), 'auto', NOW)[0]).toMatchObject({ action: 'propose' })
  })
})

describe('proposalMode (#1659)', () => {
  it('keeps verbosity in trial whatever the mode, and lets a scorer an outcome calibrates file in auto', () => {
    expect(proposalMode('verbosity', 'auto')).toBe('trial')
    expect(proposalMode('task_compliance', 'auto')).toBe('auto')
    expect(proposalMode('efficiency', 'auto')).toBe('auto')
    const due: OpenFailure[] = Array.from({ length: FAILURES_DUE }, (_, i) => ({
      id: i + 1,
      scorer: 'verbosity',
      role: 'builder',
      at: ago(HOUR),
    }))
    expect(decideGroups(due, [], 'auto', NOW)[0]).toMatchObject({
      action: 'propose',
      mode: 'trial',
    })
  })
})

describe('proposalSignature', () => {
  it('signs a proposal by its scorer, its role and its oldest verdict', () => {
    expect(proposalSignature('efficiency', 'builder', [12, 4, 9])).toBe(
      'self-improve:efficiency:builder:4',
    )
  })
})

describe('backfillPreview', () => {
  const verbosity = SCORERS.find((s) => s.key === 'verbosity')!
  const passes = [
    ...Array.from({ length: 10 }, (_, i) => ({ runId: i + 1, role: 'reviewer' as const })),
    { runId: 99, role: 'merger' as const },
  ]
  const judged = new Set([1, 2, 3, 4].map((runId) => pairKey(runId, 'verbosity')))

  it('adds every pair without a verdict at a full sample', () => {
    expect(backfillPreview(passes, judged, verbosity, 100)).toEqual({
      already: 4,
      adds: 6,
      remaining: 0,
    })
  })

  it('adds nothing at a sample of 0, and says how many stay unjudged', () => {
    expect(backfillPreview(passes, judged, verbosity, 0)).toEqual({
      already: 4,
      adds: 0,
      remaining: 6,
    })
  })

  it('counts a verdict of another scorer as no verdict of this one', () => {
    const other = new Set([pairKey(1, 'efficiency')])
    expect(backfillPreview(passes, other, verbosity, 100)).toMatchObject({ already: 0, adds: 10 })
  })

  it('adds up to the pairs of the period at any sample', () => {
    const preview = backfillPreview(passes, judged, verbosity, 50)
    expect(preview.already + preview.adds + preview.remaining).toBe(10)
    expect(preview.adds).toBe(
      [5, 6, 7, 8, 9, 10].filter((runId) => sampled(runId, 'verbosity', 50)).length,
    )
  })

  it('is all zeros for a period with no pass of the scorer', () => {
    expect(backfillPreview([{ runId: 1, role: 'merger' }], new Set(), verbosity, 100)).toEqual({
      already: 0,
      adds: 0,
      remaining: 0,
    })
  })
})

describe('a scorer of a task (#1236)', () => {
  const rework = SCORERS.find((s) => s.key === 'rework')!

  it('judges only the pass that stands for a finished task, once per task', () => {
    const passes = [
      { runId: 1, role: 'builder' as const, finishedTask: true },
      { runId: 2, role: 'builder' as const },
      { runId: 3, role: 'reviewer' as const },
      { runId: 4, role: 'builder' as const, finishedTask: true },
    ]
    expect(pairsToJudge(passes, [rework], new Set(), () => 100)).toEqual([
      { runId: 1, role: 'builder', scorer: 'rework' },
      { runId: 4, role: 'builder', scorer: 'rework' },
    ])
    expect(pairsToJudge(passes, [rework], new Set([pairKey(1, 'rework')]), () => 100)).toEqual([
      { runId: 4, role: 'builder', scorer: 'rework' },
    ])
  })

  it('takes a task whose first pass ran before the period, and gives that pass to no scorer of a pass', () => {
    const passes = [
      { runId: 9, role: 'builder' as const },
      { runId: 1, role: 'builder' as const, finishedTask: true, taskOnly: true },
    ]
    expect(pairsToJudge(passes, [rework], new Set(), () => 100)).toEqual([
      { runId: 1, role: 'builder', scorer: 'rework' },
    ])
    expect(pairsToJudge(passes, FIRST, new Set(), () => 100).map((p) => p.runId)).toEqual([9, 9, 9])
    expect(backfillPreview(passes, new Set(), rework, 100)).toMatchObject({ adds: 1 })
    const efficiency = SCORERS.find((s) => s.key === 'efficiency')!
    expect(backfillPreview(passes, new Set(), efficiency, 100)).toMatchObject({ adds: 1 })
  })

  it('leaves the scorers of a pass as they were', () => {
    const passes = [
      { runId: 1, role: 'builder' as const, finishedTask: true },
      { runId: 2, role: 'builder' as const },
    ]
    const efficiency = SCORERS.filter((s) => s.key === 'efficiency')
    expect(pairsToJudge(passes, efficiency, new Set(), () => 100)).toHaveLength(2)
  })

  it('counts tasks, not passes, in a backfill preview', () => {
    const passes = [
      { runId: 1, role: 'builder' as const, finishedTask: true },
      { runId: 2, role: 'builder' as const },
      { runId: 3, role: 'builder' as const },
      { runId: 4, role: 'builder' as const, finishedTask: true },
    ]
    expect(backfillPreview(passes, new Set([pairKey(4, 'rework')]), rework, 100)).toEqual({
      already: 1,
      adds: 1,
      remaining: 0,
    })
  })

  it('groups its failures by role, and records a proposal as in trial until it is calibrated (#1235)', () => {
    const due: OpenFailure[] = Array.from({ length: FAILURES_DUE }, (_, i) => ({
      id: i + 1,
      scorer: 'rework',
      role: 'builder',
      at: ago(HOUR),
    }))
    expect(rework.calibrated).toBe(false)
    expect(decideGroups(due, [], 'auto', NOW)).toEqual([
      expect.objectContaining({
        action: 'propose',
        scorer: 'rework',
        role: 'builder',
        mode: 'trial',
      }),
    ])
    const trialFact: GroupFacts[] = [
      { scorer: 'rework', role: 'builder', openIssue: null, lastTrialAt: ago(HOUR) },
    ]
    expect(decideGroups(due, trialFact, 'auto', NOW)[0]).toMatchObject({
      action: 'wait',
      reason: 'trial_recorded',
    })
    expect(decideGroups(failures(FAILURES_DUE), [], 'auto', NOW)[0]).toMatchObject({
      mode: 'auto',
    })
  })
})
