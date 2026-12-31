import { describe, expect, it } from 'vitest'

import { BANDS } from '../metrics/config'

import type { TaskHistory } from './evidence'
import {
  OUTCOME_SCORERS,
  outcomeLabels,
  outcomeValues,
  reworkLabel,
  roleBand,
  sentBackForAcceptance,
  seriesBand,
  timedOutRuns,
  upperBand,
  type OutcomeEvent,
  type OutcomePass,
  type OutcomeTask,
} from './outcome'
import { failed, scorerOf } from './scorers'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute))

const pass = (
  runId: number,
  taskId: number,
  role: string,
  minute: number,
  more: Partial<OutcomePass> = {},
): OutcomePass => ({
  runId,
  taskId,
  role,
  at: at(minute),
  ok: true,
  costUsd: 1,
  steps: 40,
  ...more,
})

const task = (id: number, more: Partial<OutcomeTask> = {}): OutcomeTask => ({
  id,
  stage: 'released',
  firstReview: 'approve',
  reverted: false,
  releaseFinding: undefined,
  ...more,
})

/** A period of passes of every role with costs and steps close to each other, so the bands can be read. */
const period: OutcomePass[] = Array.from({ length: 10 }, (_, i) => [
  pass(1000 + i, 900 + i, 'builder', i, { costUsd: 1 + (i % 3) * 0.1, steps: 40 + (i % 3) }),
  pass(2000 + i, 900 + i, 'merger', i, { costUsd: 0.2 + (i % 3) * 0.01, steps: 10 + (i % 3) }),
]).flat()

const labelsOf = (input: {
  label: OutcomePass[]
  tasks: OutcomeTask[]
  events?: OutcomeEvent[]
  bandPasses?: OutcomePass[]
}) =>
  outcomeLabels({
    label: input.label,
    passes: input.label,
    bandPasses: input.bandPasses ?? [...period, ...input.label],
    tasks: new Map(input.tasks.map((t) => [t.id, t])),
    events: input.events ?? [],
  })

const of = (labels: ReturnType<typeof labelsOf>, scorer: string, runId: number) =>
  labels.find((l) => l.scorer === scorer && l.runId === runId)?.label

const sendBack = (taskId: number, minute: number, detail: Record<string, unknown> = {}) => ({
  taskId,
  stage: 'intake',
  at: at(minute),
  detail: { decision: 'request_changes', note: 'the acceptance is not met', ...detail },
})

describe('task_compliance outcome (#1659)', () => {
  it('a released task approved in its first round passes task_compliance', () => {
    const labels = labelsOf({ label: [pass(1, 1, 'builder', 1)], tasks: [task(1)] })
    expect(of(labels, 'task_compliance', 1)).toBe('fully_compliant')
  })

  it('a pass sent back fails task_compliance, and the pass after it gets nothing', () => {
    const labels = labelsOf({
      label: [pass(1, 1, 'builder', 1), pass(2, 1, 'builder', 5)],
      tasks: [task(1)],
      events: [sendBack(1, 3)],
    })
    expect(of(labels, 'task_compliance', 1)).toBe('non_compliant')
    expect(of(labels, 'task_compliance', 2)).toBeUndefined()
  })

  it('does not count a withdrawn send-back or a run that only merged the base', () => {
    expect(sentBackForAcceptance({ decision: 'request_changes', withdrawn: true })).toBe(false)
    expect(
      sentBackForAcceptance({ decision: 'request_changes', automatic: true, mergeBase: true }),
    ).toBe(false)
    expect(sentBackForAcceptance({ decision: 'retry' })).toBe(false)
    const labels = labelsOf({
      label: [pass(1, 1, 'builder', 1)],
      tasks: [task(1)],
      events: [sendBack(1, 3, { withdrawn: true })],
    })
    expect(of(labels, 'task_compliance', 1)).toBe('fully_compliant')
  })

  it('a reverted change fails task_compliance on its last builder pass', () => {
    const labels = labelsOf({
      label: [pass(1, 1, 'builder', 1), pass(2, 1, 'builder', 4)],
      tasks: [task(1, { reverted: true })],
    })
    expect(of(labels, 'task_compliance', 1)).toBeUndefined()
    expect(of(labels, 'task_compliance', 2)).toBe('non_compliant')
  })

  it('a reproduced finding fails only the task alone in its release', () => {
    const alone = labelsOf({
      label: [pass(1, 1, 'builder', 1)],
      tasks: [task(1, { releaseFinding: 'alone' })],
    })
    expect(of(alone, 'task_compliance', 1)).toBe('non_compliant')
    const shared = labelsOf({
      label: [pass(1, 1, 'builder', 1)],
      tasks: [task(1, { releaseFinding: 'shared' })],
    })
    expect(of(shared, 'task_compliance', 1)).toBeUndefined()
  })

  it('gives nothing to a task not released, or not approved in its first round', () => {
    for (const t of [
      task(1, { stage: 'done' }),
      task(1, { stage: 'review' }),
      task(1, { firstReview: 'changes' }),
      task(1, { firstReview: undefined }),
    ]) {
      expect(
        of(labelsOf({ label: [pass(1, 1, 'builder', 1)], tasks: [t] }), 'task_compliance', 1),
      ).toBeUndefined()
    }
  })
})

describe('efficiency outcome (#1659)', () => {
  it('passes a pass inside both bands of a task that finished', () => {
    const labels = labelsOf({
      label: [pass(1, 1, 'builder', 1)],
      tasks: [task(1, { stage: 'done' })],
    })
    expect(of(labels, 'efficiency', 1)).toBe('efficient')
  })

  it('fails a pass above the upper band of its role, for cost or for steps', () => {
    const costly = labelsOf({
      label: [pass(1, 1, 'builder', 1, { costUsd: 50 })],
      tasks: [task(1)],
    })
    expect(of(costly, 'efficiency', 1)).toBe('severely_wasteful')
    const long = labelsOf({ label: [pass(1, 1, 'merger', 1, { steps: 900 })], tasks: [task(1)] })
    expect(of(long, 'efficiency', 1)).toBe('severely_wasteful')
  })

  it('fails the last pass of its role before the task failed out of time', () => {
    const labels = labelsOf({
      label: [pass(1, 1, 'builder', 1, { ok: false })],
      tasks: [task(1, { stage: 'failed' })],
      events: [
        {
          taskId: 1,
          stage: 'failed',
          at: at(2),
          detail: { error: 'the agent did not finish: it timed out after 40 minutes' },
        },
      ],
    })
    expect(of(labels, 'efficiency', 1)).toBe('severely_wasteful')
  })

  it('gives nothing with no band, no cost, an unfinished task or a pass that failed', () => {
    const few = labelsOf({
      label: [pass(1, 1, 'builder', 1)],
      tasks: [task(1)],
      bandPasses: period.slice(0, BANDS.minBaselinePoints - 2),
    })
    expect(of(few, 'efficiency', 1)).toBeUndefined()
    for (const [p, t] of [
      [pass(1, 1, 'builder', 1, { costUsd: null }), task(1)],
      [pass(1, 1, 'builder', 1, { steps: null }), task(1)],
      [pass(1, 1, 'builder', 1), task(1, { stage: 'review' })],
      [pass(1, 1, 'builder', 1, { ok: false }), task(1)],
    ] as const) {
      expect(of(labelsOf({ label: [p], tasks: [t] }), 'efficiency', 1)).toBeUndefined()
    }
  })

  it('reads the band of the period', () => {
    expect(upperBand([1, 2])).toBeUndefined()
    expect(upperBand(Array(BANDS.minBaselinePoints).fill(3))).toBe(3)
    const values = [1, 2, 3, 4, 5, 6, 7]
    const band = upperBand(values)!
    expect(band).toBeGreaterThan(7)
  })
})

describe('the scorers an outcome labels (#1659)', () => {
  it('rework and the retired verbosity get no outcome label (#1947)', () => {
    expect(OUTCOME_SCORERS).not.toContain('verbosity')
    expect(OUTCOME_SCORERS).not.toContain('rework')
    const labels = labelsOf({
      label: [
        pass(1, 1, 'builder', 1),
        pass(2, 1, 'reviewer', 2),
        pass(3, 2, 'builder', 3, { costUsd: 99 }),
      ],
      tasks: [task(1), task(2, { reverted: true })],
      events: [sendBack(2, 4)],
    })
    expect(labels.length).toBeGreaterThan(0)
    expect(labels.every((l) => (OUTCOME_SCORERS as readonly string[]).includes(l.scorer))).toBe(
      true,
    )
  })

  it('labels with the best judged label for a pass and the worst for a failure', () => {
    expect(outcomeValues(scorerOf('task_compliance')!)).toEqual({
      pass: 'fully_compliant',
      fail: 'non_compliant',
    })
  })

  it('skips an answer to the owner and a quota stop', () => {
    const labels = labelsOf({
      label: [
        pass(1, 1, 'builder', 1, { conversation: true }),
        pass(2, 1, 'builder', 2, { quota: true }),
      ],
      tasks: [task(1)],
    })
    expect(labels).toEqual([])
  })
})

describe('the band a pass is held to (#1812)', () => {
  it('gives the mean and the upper band of a series, the same upper band the label uses', () => {
    const values = [1, 2, 3, 4, 5, 6, 7]
    const band = seriesBand(values)!
    expect(band.mean).toBe(4)
    expect(band.upper).toBe(upperBand(values))
    expect(seriesBand([1, 2])).toBeUndefined()
    expect(seriesBand(Array(BANDS.minBaselinePoints).fill(3))).toEqual({ mean: 3, upper: 3 })
  })

  it('reads one role, and counts no conversation and no quota stop', () => {
    const extra = [
      pass(1, 1, 'builder', 1, { conversation: true, costUsd: 100, steps: 900 }),
      pass(2, 1, 'builder', 1, { quota: true, costUsd: 100, steps: 900 }),
    ]
    const band = roleBand([...period, ...extra], 'builder')
    const builders = period.filter((p) => p.role === 'builder')
    expect(band.cost).toEqual(seriesBand(builders.map((p) => p.costUsd!)))
    expect(band.steps).toEqual(seriesBand(builders.map((p) => p.steps!)))
    expect(band.cost!.mean).toBeCloseTo(1.09)
    expect(roleBand(period, 'planner')).toEqual({ cost: undefined, steps: undefined })
  })

  it('names the passes that ran out of time, the last of each role before the failure', () => {
    const passes = [
      pass(1, 1, 'builder', 1),
      pass(2, 1, 'builder', 3),
      pass(3, 2, 'builder', 3),
      pass(4, 1, 'builder', 9),
    ]
    const failed = (taskId: number, error: string) => ({
      taskId,
      stage: 'failed',
      at: at(5),
      detail: { error },
    })
    expect([
      ...timedOutRuns(passes, [
        failed(1, 'the agent did not finish: it timed out after 40 minutes'),
        failed(2, 'the checks failed'),
      ]),
    ]).toEqual([2])
  })
})

describe('reworkLabel: the rework of a finished task, computed from its history with no judge (#1947)', () => {
  const rework = scorerOf('rework')!
  const start = at(0)
  const approve = {
    round: 1,
    sha: 'a'.repeat(40),
    verdict: 'approve' as const,
    summary: 'ok',
    findings: [],
    at: at(20),
  }
  const builder = (attempt: number, minute: number) => ({
    role: 'builder',
    conversation: false,
    attempt,
    ok: true,
    durationMs: 60_000,
    costUsd: 1,
    at: at(minute),
  })
  const clean: TaskHistory = {
    reviews: [approve],
    stages: [
      { stage: 'build', detail: { attempt: 1 }, at: start },
      { stage: 'review', detail: {}, at: at(15) },
      { stage: 'done', detail: {}, at: at(30) },
    ],
    passes: [builder(1, 1)],
  }
  const withStages = (...stages: TaskHistory['stages']): TaskHistory => ({
    ...clean,
    stages: [...clean.stages, ...stages],
  })

  it('passes a task approved in its first round with no rework, send-back or retry', () => {
    expect(reworkLabel(rework, clean)).toEqual({
      label: expect.objectContaining({ value: 'no_avoidable_rework', judged: true }),
      reason: expect.stringContaining('no judge was asked'),
    })
  })

  it("fails a task whose send-back stood, a person's or the factory's", () => {
    for (const detail of [
      { decision: 'request_changes', note: 'ci red', automatic: true },
      { decision: 'request_changes', note: 'rename it', decisionId: 1 },
    ]) {
      const verdict = reworkLabel(rework, withStages({ stage: 'intake', detail, at: at(25) }))!
      expect(verdict.label.value).toBe('severe_avoidable_rework')
      expect(failed(verdict.label)).toBe(true)
      expect(verdict.reason).toContain('send-back')
    }
  })

  it('is the label that could not tell for a retry of the environment alone, or a send-back withdrawn', () => {
    const retry = withStages({ stage: 'build', detail: { attempt: 2 }, at: at(10) })
    const withdrawn = withStages({
      stage: 'intake',
      detail: { decision: 'request_changes', withdrawn: true },
      at: at(25),
    })
    const changes: TaskHistory = {
      ...clean,
      reviews: [
        { ...approve, verdict: 'changes' },
        { ...approve, round: 2 },
      ],
    }
    for (const history of [retry, withdrawn, changes]) {
      const verdict = reworkLabel(rework, history)!
      expect(verdict.label).toEqual({ value: 'insufficient_evidence', score: 0, judged: false })
      expect(failed(verdict.label)).toBe(false)
    }
  })
})
