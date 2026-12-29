import { describe, expect, it } from 'vitest'

import {
  ABSTENTION_MAX,
  KAPPA_MIN,
  MIN_PAIRS,
  TRUTH_RESOLUTION,
  calibrationAsk,
  calibrationPeriod,
  judgeLabelsOf,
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
