import { describe, expect, it } from 'vitest'

import {
  ABSTENTION_MAX,
  KAPPA_MIN,
  LOOPTRACE_ALONE_DAYS,
  MIN_PAIRS,
  TRUTH_RESOLUTION,
  answeredStreak,
  calibrationAsk,
  calibrationPeriod,
  handedToLoopTrace,
  judgeLabelsOf,
  judgedByLoopTrace,
  nativeVerdictOf,
  loopTraceAlone,
  loopTraceStatus,
  trustedWith,
  type LoopTraceAnswer,
} from './looptrace-calibration'
import { SCORERS, scorerOf } from './scorers'

const evaluator = 'efficiency_0a1b2c3d'

const good: LoopTraceAnswer = {
  outcome: 'answered',
  evaluatorName: evaluator,
  reason: '',
  judgeModelSeen: null,
  promptHashSeen: null,
  n: 40,
  abstained: 1,
  agreement: 0.9,
  kappa: 0.7,
  falsePassRate: 0.1,
  abstentionRate: 1 / 41,
}

describe('loopTraceStatus', () => {
  it('is calibrated within every limit', () => {
    expect(loopTraceStatus(good, 0.2, evaluator)).toBe('calibrated')
  })

  it('is above the threshold when the false pass rate passes the owner limit', () => {
    expect(loopTraceStatus({ ...good, falsePassRate: 0.25 }, 0.2, evaluator)).toBe(
      'above_threshold',
    )
    expect(loopTraceStatus({ ...good, falsePassRate: 0.2 }, 0.2, evaluator)).toBe('calibrated')
  })

  it('holds back a judge whose agreement is no better than chance would give', () => {
    expect(loopTraceStatus({ ...good, kappa: KAPPA_MIN - 0.01 }, 0.2, evaluator)).toBe(
      'low_agreement',
    )
    expect(loopTraceStatus({ ...good, kappa: null }, 0.2, evaluator)).toBe('insufficient')
  })

  it('holds back a judge that abstains too often', () => {
    expect(
      loopTraceStatus({ ...good, abstentionRate: ABSTENTION_MAX + 0.01 }, 0.2, evaluator),
    ).toBe('abstains')
  })

  it('is insufficient with too few pairs or no bad work to tell a false pass by', () => {
    expect(loopTraceStatus({ ...good, n: MIN_PAIRS - 1 }, 0.2, evaluator)).toBe('insufficient')
    // A scorer the factory sends no truth for (verbosity, rework) pairs nothing.
    expect(
      loopTraceStatus(
        { ...good, n: 0, abstained: 0, kappa: null, falsePassRate: null },
        0.2,
        evaluator,
      ),
    ).toBe('insufficient')
    expect(loopTraceStatus({ ...good, falsePassRate: null }, 0.2, evaluator)).toBe('insufficient')
  })

  it('is another judge when LoopTrace names a model or a prompt the factory did not send', () => {
    expect(loopTraceStatus({ ...good, promptHashSeen: 'sha256:other' }, 0.2, evaluator)).toBe(
      'other_judge',
    )
    expect(loopTraceStatus({ ...good, judgeModelSeen: 'gpt-x' }, 0.2, evaluator)).toBe(
      'other_judge',
    )
  })

  it('lets a native evaluator name the model and prompt it calls itself (#1744)', () => {
    const named = { ...good, judgeModelSeen: 'gpt-6-luna', promptHashSeen: 'sha256:abc' }
    expect(loopTraceStatus(named, 0.2, evaluator, { native: true })).toBe('calibrated')
    expect(loopTraceStatus({ ...named, kappa: 0.1 }, 0.2, evaluator, { native: true })).toBe(
      'low_agreement',
    )
    expect(loopTraceStatus(named, 0.2, 'efficiency_native_0a1b2c3d', { native: true })).toBe(
      'other_judge',
    )
    expect(loopTraceStatus(named, 0.2, evaluator)).toBe('other_judge')
  })

  it("counts no answer LoopTrace gave about another judge's evaluator, nor one that names none", () => {
    // An answer for the evaluator of another model or other instructions is not this judge's.
    expect(loopTraceStatus({ ...good, evaluatorName: 'efficiency_ffffffff' }, 0.2, evaluator)).toBe(
      'other_judge',
    )
    // One asked before each judge had an evaluator of its own read every judge of the scorer together.
    expect(loopTraceStatus({ ...good, evaluatorName: null }, 0.2, evaluator)).toBe('other_judge')
    expect(
      loopTraceStatus({ ...good, evaluatorName: null, outcome: 'unreached' }, 0.2, evaluator),
    ).toBe('other_judge')
    expect(trustedWith('calibrated', 'other_judge')).toBe(false)
  })

  it('says what LoopTrace did not answer', () => {
    expect(loopTraceStatus({ ...good, outcome: 'unreached', reason: 'down' }, 0.2, evaluator)).toBe(
      'unreached',
    )
    expect(loopTraceStatus({ ...good, outcome: 'refused', reason: 'auto' }, 0.2, evaluator)).toBe(
      'refused',
    )
  })
})

describe('trustedWith', () => {
  it('needs both calibrations when LoopTrace answered', () => {
    expect(trustedWith('calibrated', 'calibrated')).toBe(true)
    expect(trustedWith('calibrated', 'above_threshold')).toBe(false)
    expect(trustedWith('calibrated', 'refused')).toBe(false)
    expect(trustedWith('above_threshold', 'calibrated')).toBe(false)
  })

  it("falls back to the factory's own calibration when LoopTrace was not reached or not asked", () => {
    expect(trustedWith('calibrated', 'unreached')).toBe(true)
    expect(trustedWith('calibrated', undefined)).toBe(true)
    expect(trustedWith('never', 'unreached')).toBe(false)
  })
})

describe('what the factory asks LoopTrace', () => {
  it("measures each scorer against its own truth, with that scorer's own pass and fail", () => {
    const period = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-28T00:00:00Z') }
    for (const scorer of SCORERS) {
      const ask = calibrationAsk(scorer, period)
      expect(ask.groundTruth).toEqual({ source: 'span_evaluation', name: `truth_${scorer.key}` })
      expect(ask.mapping).toEqual(judgeLabelsOf(scorer))
      expect(ask.mapping.pass).not.toContain('released')
    }
    expect(calibrationAsk(scorerOf('task_compliance')!, period).mapping).toEqual({
      pass: ['fully_compliant', 'minor_deviation'],
      fail: ['partial', 'non_compliant'],
    })
  })

  it('pairs a pass whose truth changed with the newest truth, as the factory reads its own label', () => {
    expect(TRUTH_RESOLUTION).toBe('latest')
  })

  it("splits a scorer's judged labels into pass and fail, leaving out the one that could not tell", () => {
    expect(judgeLabelsOf(scorerOf('efficiency')!)).toEqual({
      pass: ['efficient', 'minor_waste'],
      fail: ['significant_waste', 'severely_wasteful'],
    })
  })

  it('reads the whole window the outcome labels cover, since the evaluator holds only its own judge', () => {
    const now = new Date('2026-12-28T12:00:00Z')
    expect(calibrationPeriod(now)).toEqual({ from: new Date('2026-11-28T12:00:00Z'), to: now })
  })
})

describe('a native evaluator that passes takes over its scorer (#1745)', () => {
  const native = 'efficiency_native_0a1b2c3d'
  const answer: LoopTraceAnswer = {
    ...good,
    evaluatorName: native,
    judgeModelSeen: 'gpt-6-luna',
    promptHashSeen: 'sha256:native',
  }

  it('hands over within every limit, under the same limits as any judge', () => {
    expect(handedToLoopTrace(answer, 0.2, native)).toBe(true)
  })

  it('keeps the factory judge for a request not answered, another evaluator, or any limit passed', () => {
    expect(handedToLoopTrace(undefined, 0.2, native)).toBe(false)
    expect(handedToLoopTrace({ ...answer, outcome: 'unreached' }, 0.2, native)).toBe(false)
    expect(handedToLoopTrace({ ...answer, outcome: 'refused' }, 0.2, native)).toBe(false)
    expect(handedToLoopTrace(answer, 0.2, 'efficiency_0a1b2c3d')).toBe(false)
    expect(handedToLoopTrace({ ...answer, n: MIN_PAIRS - 1 }, 0.2, native)).toBe(false)
    expect(handedToLoopTrace({ ...answer, kappa: KAPPA_MIN - 0.01 }, 0.2, native)).toBe(false)
    expect(
      handedToLoopTrace({ ...answer, abstentionRate: ABSTENTION_MAX + 0.01 }, 0.2, native),
    ).toBe(false)
    expect(handedToLoopTrace({ ...answer, falsePassRate: 0.15 }, 0.1, native)).toBe(false)
  })

  const efficiency = scorerOf('efficiency')!
  const evaluation = {
    traceId: 't',
    spanId: 's',
    label: 'severely_wasteful',
    score: 0,
    explanation: 'looped on the same test',
    judgeModel: 'gpt-6-luna',
    promptHash: 'sha256:native',
    costUsd: 0.002,
    evaluatedAt: '2026-12-28T11:00:00.000Z',
  }
  const pass = { runId: 7, taskId: 3, role: 'merger' as const }

  it("keeps a failure as a verdict with its pass, label, LoopTrace's model and prompt hash", () => {
    expect(nativeVerdictOf(efficiency, evaluation, pass, native)).toEqual({
      runId: 7,
      taskId: 3,
      scorer: 'efficiency',
      role: 'merger',
      outcome: 'judged',
      label: 'severely_wasteful',
      score: 0,
      judged: true,
      failed: true,
      reason: 'looped on the same test',
      cause: null,
      judgeModel: 'gpt-6-luna',
      fingerprint: 'sha256:native',
      passProbability: null,
      confidence: null,
      costUsd: 0.002,
    })
    expect(
      nativeVerdictOf(efficiency, { ...evaluation, explanation: null }, pass, native)?.reason,
    ).toContain(native)
  })

  it('keeps nothing for a passing or unknown label, a trace of no pass, or a role the scorer does not judge', () => {
    expect(nativeVerdictOf(efficiency, { ...evaluation, label: 'efficient' }, pass, native)).toBe(
      undefined,
    )
    expect(nativeVerdictOf(efficiency, { ...evaluation, label: 'odd' }, pass, native)).toBe(
      undefined,
    )
    expect(nativeVerdictOf(efficiency, { ...evaluation, label: null }, pass, native)).toBe(
      undefined,
    )
    expect(nativeVerdictOf(efficiency, evaluation, undefined, native)).toBeUndefined()
    expect(
      nativeVerdictOf(efficiency, evaluation, { ...pass, role: 'reviewer' }, native),
    ).toBeUndefined()
  })
})

describe("the factory's calibration gate goes once LoopTrace answered 14 days in a row (#1746)", () => {
  const now = new Date('2026-12-29T09:00:00Z')
  /** One answer a day on the `days` UTC days ending today, at varied hours. */
  const daily = (days: number, skip: number[] = []) =>
    Array.from({ length: days }, (_, i) => i)
      .filter((i) => !skip.includes(i))
      .map((i) => new Date(Date.UTC(2026, 11, 29 - i, i % 2 === 0 ? 1 : 23)))

  it('counts the UTC days in a row that end today', () => {
    expect(LOOPTRACE_ALONE_DAYS).toBe(14)
    expect(answeredStreak([], now)).toBe(0)
    expect(answeredStreak(daily(13), now)).toBe(13)
    expect(answeredStreak(daily(30), now)).toBe(14)
    // Several answers on one day count once.
    expect(answeredStreak([...daily(3), ...daily(3)], now)).toBe(3)
  })

  it('is not alone on day 13, and is from day 14', () => {
    expect(loopTraceAlone(daily(13), now)).toBe(false)
    expect(loopTraceAlone(daily(14), now)).toBe(true)
  })

  it('starts again after a day with no answer, and needs one today', () => {
    expect(answeredStreak(daily(20, [5]), now)).toBe(5)
    expect(loopTraceAlone(daily(20, [5]), now)).toBe(false)
    expect(loopTraceAlone(daily(20, [0]), now)).toBe(false)
  })

  it("still requires the factory's calibration on day 13", () => {
    const alone = loopTraceAlone(daily(13), now)
    expect(trustedWith('never', 'calibrated', { loopTraceAlone: alone })).toBe(false)
    expect(trustedWith('calibrated', 'calibrated', { loopTraceAlone: alone })).toBe(true)
  })

  it("requires only LoopTrace's from day 14", () => {
    const alone = loopTraceAlone(daily(14), now)
    expect(trustedWith('never', 'calibrated', { loopTraceAlone: alone })).toBe(true)
    expect(trustedWith('stale', 'calibrated', { loopTraceAlone: alone })).toBe(true)
    // It never loosens past LoopTrace's own limits.
    expect(trustedWith('calibrated', 'above_threshold', { loopTraceAlone: alone })).toBe(false)
    expect(trustedWith('calibrated', 'unreached', { loopTraceAlone: alone })).toBe(false)
    expect(trustedWith('calibrated', undefined, { loopTraceAlone: alone })).toBe(false)
  })

  it('a scorer LoopTrace does not judge keeps requiring both, as before', () => {
    expect(trustedWith('never', 'calibrated')).toBe(false)
    expect(trustedWith('calibrated', 'calibrated')).toBe(true)
    expect(trustedWith('calibrated', 'unreached')).toBe(true)
  })
})

describe('judgedByLoopTrace (#1746)', () => {
  const native = 'efficiency_native_0a1b2c3d'
  const answer: LoopTraceAnswer = {
    ...good,
    evaluatorName: native,
    judgeModelSeen: 'gpt-6-luna',
    promptHashSeen: 'sha256:native',
  }
  const efficiency = scorerOf('efficiency')!
  const verbosity = scorerOf('verbosity')!

  it('is LoopTrace for a scorer that judges and whose native evaluator passes', () => {
    expect(judgedByLoopTrace(efficiency, answer, 0.2, native, 10)).toBe(true)
  })

  it('is the factory for a scorer turned off, one that never files, or a native evaluator that does not pass', () => {
    expect(judgedByLoopTrace(efficiency, answer, 0.2, native, 0)).toBe(false)
    expect(judgedByLoopTrace(verbosity, answer, 0.2, native, 10)).toBe(false)
    expect(judgedByLoopTrace(efficiency, { ...answer, falsePassRate: 0.5 }, 0.2, native, 10)).toBe(
      false,
    )
    expect(judgedByLoopTrace(efficiency, undefined, 0.2, native, 10)).toBe(false)
  })
})
