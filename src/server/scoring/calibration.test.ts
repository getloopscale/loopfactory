import { describe, expect, it } from 'vitest'

import {
  ABSTENTION_MAX,
  CALIBRATION_MIN_LABELS,
  CALIBRATION_SET_MAX,
  agreementOf,
  calibrationStatus,
  candidateOrder,
  drawCalibrationSet,
  labelProblem,
  outOfTime,
  rerunDue,
  reviewRoundsOf,
  sentBackRuns,
  signalsOf,
  trusted,
  type CalibrationEntry,
} from './calibration'
import { failed, labelOf, scorerOf } from './scorers'

const efficiency = scorerOf('efficiency')!
const compliance = scorerOf('task_compliance')!

const entry = (humanLabel: string, judgeLabel: string | null): CalibrationEntry => ({
  humanLabel,
  outcome: judgeLabel === null ? 'error' : 'judged',
  judgeLabel,
})

const CURRENT = { judgeModel: 'judge/model', fingerprint: 'abc' }

describe('agreementOf (#1235)', () => {
  it('reports as false passes the share of the passes a person failed that the judge passed', () => {
    const entries = [
      // A person failed four passes; the judge passed three of them.
      entry('severely_wasteful', 'efficient'),
      entry('significant_waste', 'minor_waste'),
      entry('severely_wasteful', 'efficient'),
      entry('significant_waste', 'significant_waste'),
      // And passed two, which the judge passed too.
      entry('efficient', 'efficient'),
      entry('minor_waste', 'efficient'),
    ]
    const agreement = agreementOf(efficiency, entries)
    expect(agreement).toMatchObject({
      entries: 6,
      humanFailed: 4,
      falsePasses: 3,
      exact: 2,
      passFail: 3,
    })
    expect(agreement.falsePassRate).toBe(3 / 4)
    expect(agreement.exactRate).toBe(2 / 6)
    expect(agreement.passFailRate).toBe(3 / 6)
  })

  it('counts an answer that did not read, or a judge that could not tell, as agreeing with nothing', () => {
    const agreement = agreementOf(efficiency, [
      entry('severely_wasteful', null),
      entry('severely_wasteful', 'insufficient_evidence'),
      entry('efficient', 'efficient'),
    ])
    expect(agreement).toMatchObject({
      answered: 2,
      invalid: 1,
      abstained: 1,
      usable: 1,
      exact: 1,
      passFail: 1,
      humanFailed: 2,
      falsePasses: 0,
    })
  })

  it('has no false-pass rate when a person failed nothing', () => {
    expect(agreementOf(efficiency, [entry('efficient', 'efficient')]).falsePassRate).toBeNull()
    expect(agreementOf(efficiency, []).exactRate).toBeNull()
  })
})

describe('calibrationStatus (#1235)', () => {
  it('is insufficient when the judge could not tell, even at a threshold of zero', () => {
    // One pass a person failed, and the judge abstained: no judgement was made, so nothing is calibrated.
    const abstained = {
      ...CURRENT,
      agreement: agreementOf(efficiency, [entry('severely_wasteful', 'insufficient_evidence')]),
    }
    expect(calibrationStatus(abstained, CURRENT, 0)).toBe('insufficient')
    const mixed = {
      ...CURRENT,
      agreement: agreementOf(efficiency, [
        entry('severely_wasteful', 'severely_wasteful'),
        entry('efficient', 'insufficient_evidence'),
      ]),
    }
    expect(calibrationStatus(mixed, CURRENT, 0.2)).toBe('insufficient')
  })

  const run = (entries: CalibrationEntry[], over: Partial<typeof CURRENT> = {}) => ({
    ...CURRENT,
    ...over,
    agreement: agreementOf(efficiency, entries),
  })
  const good = [entry('severely_wasteful', 'severely_wasteful'), entry('efficient', 'efficient')]
  const times = (n: number, e: CalibrationEntry) => Array.from({ length: n }, () => e)

  it('counts an abstention on a pass a person failed as a false pass', () => {
    // 1 abstention in 20 entries (5%), on one of the 10 passes a person failed: it may hide a false pass, so it is one.
    const entries = [
      ...times(9, entry('severely_wasteful', 'severely_wasteful')),
      entry('severely_wasteful', 'insufficient_evidence'),
      ...times(10, entry('efficient', 'efficient')),
    ]
    expect(calibrationStatus(run(entries), CURRENT, 0.1)).toBe('calibrated')
    expect(calibrationStatus(run(entries), CURRENT, 0.05)).toBe('above_threshold')
  })

  it('takes an abstention on a pass a person passed within the abstention limit, at a threshold of zero', () => {
    // 1 abstention in 11 entries (9%), on a pass a person passed: it hides no false pass.
    const entries = [
      entry('severely_wasteful', 'severely_wasteful'),
      ...times(9, entry('efficient', 'efficient')),
      entry('efficient', 'insufficient_evidence'),
    ]
    expect(calibrationStatus(run(entries), CURRENT, 0)).toBe('calibrated')
  })

  it(`is insufficient when the judge abstains on more than ${ABSTENTION_MAX * 100}% of the entries`, () => {
    // 3 abstentions in 20 entries (15%), all on passes a person passed.
    const entries = [
      ...times(10, entry('severely_wasteful', 'severely_wasteful')),
      ...times(7, entry('efficient', 'efficient')),
      ...times(3, entry('efficient', 'insufficient_evidence')),
    ]
    expect(calibrationStatus(run(entries), CURRENT, 0.2)).toBe('insufficient')
  })

  it('is never without a completed run, and stale once the model or the instructions changed', () => {
    expect(calibrationStatus(undefined, CURRENT, 0.2)).toBe('never')
    expect(calibrationStatus(run(good, { judgeModel: 'old' }), CURRENT, 0.2)).toBe('stale')
    expect(calibrationStatus(run(good, { fingerprint: 'old' }), CURRENT, 0.2)).toBe('stale')
  })

  it('is insufficient with an entry unanswered or no pass a person failed', () => {
    expect(calibrationStatus(run([...good, entry('efficient', null)]), CURRENT, 0.2)).toBe(
      'insufficient',
    )
    expect(calibrationStatus(run([entry('efficient', 'efficient')]), CURRENT, 0.2)).toBe(
      'insufficient',
    )
    expect(
      calibrationStatus(
        run([{ humanLabel: 'severely_wasteful', outcome: null, judgeLabel: null }]),
        CURRENT,
        0.2,
      ),
    ).toBe('insufficient')
  })

  it('holds the false-pass rate to the threshold, which it may equal', () => {
    const entries = [
      ...Array.from({ length: 4 }, () => entry('severely_wasteful', 'severely_wasteful')),
      entry('severely_wasteful', 'efficient'),
    ]
    expect(calibrationStatus(run(entries), CURRENT, 0.2)).toBe('calibrated')
    expect(calibrationStatus(run(entries), CURRENT, 0.1)).toBe('above_threshold')
    expect(trusted('calibrated')).toBe(true)
    for (const status of ['never', 'stale', 'insufficient', 'above_threshold'] as const) {
      expect(trusted(status)).toBe(false)
    }
  })
})

describe('rerunDue (#1235, #1659)', () => {
  it('asks for a run again for a labelled set whose last run was for another judge', () => {
    expect(
      rerunDue({
        labels: 3,
        failing: 0,
        latest: { ...CURRENT, judgeModel: 'old' },
        current: CURRENT,
      }),
    ).toBe(true)
    expect(rerunDue({ labels: 30, failing: 5, latest: CURRENT, current: CURRENT })).toBe(false)
    expect(
      rerunDue({
        labels: 0,
        failing: 0,
        latest: { ...CURRENT, fingerprint: 'x' },
        current: CURRENT,
      }),
    ).toBe(false)
  })

  it('queues a first run once enough passes are labelled and one of them failed', () => {
    const first = (labels: number, failing: number) =>
      rerunDue({ labels, failing, latest: undefined, current: CURRENT })
    expect(first(CALIBRATION_MIN_LABELS, 1)).toBe(true)
    expect(first(CALIBRATION_MIN_LABELS - 1, 1)).toBe(false)
    expect(first(CALIBRATION_MIN_LABELS, 0)).toBe(false)
    expect(first(3, 3)).toBe(false)
  })
})

describe('a calibration over outcome labels (#1659)', () => {
  it('counts an agreement for a pass the outcome passed and the judge passed', () => {
    const a = agreementOf(compliance, [entry('fully_compliant', 'fully_compliant')])
    expect(a).toMatchObject({ exact: 1, passFail: 1, humanFailed: 0, falsePasses: 0 })
  })

  it('counts a false pass for a pass the outcome failed and the judge passed', () => {
    const a = agreementOf(compliance, [
      entry('non_compliant', 'fully_compliant'),
      entry('fully_compliant', 'fully_compliant'),
    ])
    expect(a).toMatchObject({ humanFailed: 1, falsePasses: 1, falsePassRate: 1 })
  })
})

describe('drawCalibrationSet (#1826)', () => {
  type Label = { runId: number; source: string; label: string }
  const fails = (l: Label) => failed(labelOf(efficiency, l.label)!)
  /** Outcome labels on run ids `from` to `from + count - 1`, all with the same label. */
  const outcomes = (from: number, count: number, label: string): Label[] =>
    Array.from({ length: count }, (_, i) => ({ runId: from + i, source: 'outcome', label }))
  const ids = (labels: readonly Label[]) => labels.map((l) => l.runId)

  it('takes every failure of a truth whose failures are rare, then the newest passes', () => {
    const labels = [...outcomes(1, 3, 'severely_wasteful'), ...outcomes(100, 200, 'efficient')]
    const { set, drawnFailing, drawnPassing } = drawCalibrationSet(labels, fails)
    expect(set).toHaveLength(CALIBRATION_SET_MAX)
    expect([drawnFailing, drawnPassing]).toEqual([3, CALIBRATION_SET_MAX - 3])
    expect(ids(set).slice(0, 3)).toEqual([1, 2, 3])
    // The newest passes, judged oldest first.
    expect(ids(set).slice(3)).toEqual(
      Array.from({ length: CALIBRATION_SET_MAX - 3 }, (_, i) => 300 - CALIBRATION_SET_MAX + 3 + i),
    )
  })

  it('holds at least 30 failures of an efficiency truth with 56 failures in 547', () => {
    // The outcome truth of efficiency on 2026-12-30: one pass in ten failed, 56 of 547.
    const labels: Label[] = Array.from({ length: 547 }, (_, i) => ({
      runId: i + 1,
      source: 'outcome',
      label: i % 10 === 0 ? 'severely_wasteful' : 'efficient',
    }))
    expect(labels.filter(fails)).toHaveLength(55)
    labels[546] = { runId: 547, source: 'outcome', label: 'severely_wasteful' }
    expect(labels.filter(fails)).toHaveLength(56)
    const { set, drawnFailing, drawnPassing } = drawCalibrationSet(labels, fails)
    expect(set).toHaveLength(CALIBRATION_SET_MAX)
    expect(drawnFailing).toBe(30)
    expect(drawnPassing).toBe(30)
    expect(set.filter(fails).length).toBeGreaterThanOrEqual(30)
    expect(
      agreementOf(
        efficiency,
        set.map((l) => entry(l.label, l.label)),
      ).prevalence,
    ).toBe(0.5)
    // The newest failures, the newest one among them.
    expect(ids(set)).toContain(547)
    expect(ids(set)).not.toContain(1)
  })

  it("keeps every person's label, whatever it says, and draws the outcomes into the room left", () => {
    const people: Label[] = [
      { runId: 5, source: 'person', label: 'efficient' },
      { runId: 6, source: 'person', label: 'severely_wasteful' },
    ]
    const labels = [
      ...people,
      ...outcomes(10, 40, 'severely_wasteful'),
      ...outcomes(100, 40, 'efficient'),
    ]
    const { set, drawnFailing, drawnPassing } = drawCalibrationSet(labels, fails)
    expect(set).toHaveLength(CALIBRATION_SET_MAX)
    expect(ids(set)).toEqual(expect.arrayContaining([5, 6]))
    expect([drawnFailing, drawnPassing]).toEqual([30, 28])
    // Oldest pass first, as the judge reads them.
    expect(ids(set)).toEqual([...ids(set)].sort((a, b) => a - b))
  })

  it('gives the room the passes leave to more failures, and draws nothing past a full set', () => {
    const few = drawCalibrationSet(
      [...outcomes(1, 50, 'severely_wasteful'), ...outcomes(100, 5, 'efficient')],
      fails,
    )
    expect([few.drawnFailing, few.drawnPassing]).toEqual([50, 5])
    const full = drawCalibrationSet(
      [...outcomes(1, 10, 'severely_wasteful'), ...outcomes(100, 10, 'efficient')],
      fails,
      2,
    )
    expect([full.drawnFailing, full.drawnPassing]).toEqual([1, 1])
    expect(ids(full.set)).toEqual([10, 109])
    const people = drawCalibrationSet(
      [{ runId: 1, source: 'person', label: 'efficient' }, ...outcomes(10, 5, 'severely_wasteful')],
      fails,
      1,
    )
    expect([people.drawnFailing, people.drawnPassing]).toEqual([0, 0])
    expect(ids(people.set)).toEqual([1])
  })
})

describe('labelProblem (#1235)', () => {
  it("takes one of the scorer's judged labels for a role it judges", () => {
    expect(labelProblem(efficiency, 'builder', 'severely_wasteful')).toBeUndefined()
    expect(labelProblem(efficiency, 'reviewer', 'efficient')).toBe('role')
    expect(labelProblem(compliance, 'builder', 'efficient')).toBe('label')
    expect(labelProblem(efficiency, 'builder', 'insufficient_evidence')).toBe('label')
  })
})

describe('the passes offered for a label (#1235)', () => {
  it('names what went badly in a pass', () => {
    expect(signalsOf({ sentBack: false, ok: true, reviewRounds: 1, outOfTime: false })).toEqual([])
    expect(signalsOf({ sentBack: true, ok: false, reviewRounds: 6, outOfTime: true })).toEqual([
      'sent_back',
      'error',
      'review_rounds',
      'out_of_time',
    ])
  })

  it('marks as sent back the last pass of each role before a recorded send-back, whatever its attempt', () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 11, 22, 10, minutes))
    const passes = [
      // A task sent back by a person after its first attempt.
      { runId: 1, taskId: 1, role: 'builder', at: at(0) },
      { runId: 2, taskId: 1, role: 'reviewer', at: at(5) },
      { runId: 3, taskId: 1, role: 'builder', at: at(20) },
      // A task whose checks failed and that retried on its own, at attempt 2, never sent back.
      { runId: 4, taskId: 2, role: 'builder', at: at(0) },
      { runId: 5, taskId: 2, role: 'builder', at: at(10) },
    ]
    const sent = sentBackRuns(passes, [
      { taskId: 1, at: at(10), detail: { decision: 'request_changes', note: 'redo' } },
    ])
    expect([...sent].sort()).toEqual([1, 2])
  })

  it('gives a send-back to the last pass a scorer may judge, past a conversation or a quota stop', () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 11, 22, 10, minutes))
    const passes = [
      { runId: 1, taskId: 1, role: 'builder', at: at(0) },
      // The owner talked to the builder, recorded as a builder pass, then sent the work back.
      { runId: 2, taskId: 1, role: 'builder', at: at(5), conversation: true },
      { runId: 3, taskId: 1, role: 'builder', at: at(6), quota: true },
    ]
    const back = { taskId: 1, at: at(10), detail: { decision: 'request_changes' } }
    expect([...sentBackRuns(passes, [back])]).toEqual([1])
  })

  it('counts only a send-back that stands: neither a withdrawn one nor a retry', () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 11, 22, 10, minutes))
    const passes = [{ runId: 1, taskId: 1, role: 'builder', at: at(0) }]
    const event = (detail: Record<string, unknown>) => ({ taskId: 1, at: at(10), detail })
    expect(
      sentBackRuns(passes, [event({ decision: 'request_changes', withdrawn: true })]).size,
    ).toBe(0)
    expect(sentBackRuns(passes, [event({ decision: 'retry' })]).size).toBe(0)
    expect(
      sentBackRuns(passes, [event({ decision: 'request_changes', automatic: true })]).size,
    ).toBe(1)
  })

  it('counts the review rounds of a task without the conversations and quota stops', () => {
    const at = new Date(Date.UTC(2026, 11, 22, 10))
    const rounds = reviewRoundsOf([
      { runId: 1, taskId: 1, role: 'reviewer', at },
      { runId: 2, taskId: 1, role: 'reviewer', at, conversation: true },
      { runId: 3, taskId: 1, role: 'reviewer', at, quota: true },
      { runId: 4, taskId: 1, role: 'builder', at },
      { runId: 5, taskId: 2, role: 'reviewer', at },
    ])
    expect([...rounds]).toEqual([
      [1, 1],
      [2, 1],
    ])
  })

  it('reads an out-of-time failure as the coordinator does', () => {
    expect(outOfTime('no time left for the review: 3 minutes')).toBe(true)
    expect(outOfTime('the agent did not finish: the command timed out')).toBe(true)
    expect(outOfTime('lint failed')).toBe(false)
  })

  it('puts the passes with the most signals first, then the newest', () => {
    const order = candidateOrder([
      { runId: 1, signals: [] },
      { runId: 2, signals: ['sent_back'] },
      { runId: 3, signals: [] },
      { runId: 4, signals: ['sent_back', 'error'] },
    ])
    expect(order.map((c) => c.runId)).toEqual([4, 2, 3, 1])
  })
})
