import { describe, expect, it } from 'vitest'

import {
  configurationRegression,
  decideMonitorBreach,
  outcomeMonitorThreshold,
} from './config-watch'
import type { MetricName } from './config'
import type { Observation } from './history'

const INTEGRATED = new Date('2026-12-10T12:00:00Z')
const at = (day: string, hour = 10) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00Z`)

/** One day of `metric`: three observations whose mean is `value`. */
function day(metric: MetricName, date: string, values: number[]): Observation[] {
  return values.map((value, i) => ({ metric, repository: 'paulo/app', at: at(date, 8 + i), value }))
}

/** Ten days before the integration where most first verifications passed: a mean near 0.8. */
const before = (): Observation[] =>
  ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'].flatMap((d, i) =>
    day('first_pass_checks', `2026-12-${d}`, i % 2 === 0 ? [1, 1, 0] : [1, 1, 1]),
  )

/** Three days after the integration, each with three runs, at the given values. */
const after = (values: number[]): Observation[] =>
  ['11', '12', '13'].flatMap((d) => day('first_pass_checks', `2026-12-${d}`, values))

describe('configurationRegression', () => {
  it('names first_pass_checks when it falls below its band after the integration', () => {
    const verdict = configurationRegression(
      [...before(), ...after([0, 0, 1])],
      INTEGRATED,
      new Date('2026-12-14T06:00:00Z'),
    )
    expect(verdict.kind).toBe('regressed')
    if (verdict.kind !== 'regressed') return
    expect(verdict.regressions.map((r) => r.metric)).toEqual(['first_pass_checks'])
    const [r] = verdict.regressions
    expect(r.afterMean).toBeLessThan(r.low)
    expect(r.deliveriesAfter).toBe(9)
    expect(r.daysAfter).toBe(3)
    // The integration's own day counts before it only up to its instant.
    expect(r.daysBefore).toBe(10)
  })

  it('finds nothing while the indicator stays inside its band, and waits for the watch to end', () => {
    const observations = [...before(), ...after([1, 1, 0])]
    expect(
      configurationRegression(observations, INTEGRATED, new Date('2026-12-14T06:00:00Z')),
    ).toEqual({ kind: 'waiting' })
    expect(
      configurationRegression(observations, INTEGRATED, new Date('2026-12-25T00:00:00Z')),
    ).toEqual({ kind: 'clear', compared: 1 })
  })

  it('compares nothing before enough complete days after the integration', () => {
    const verdict = configurationRegression(
      [...before(), ...after([0, 0, 0])],
      INTEGRATED,
      // The 13th has not ended: two complete days are not enough.
      new Date('2026-12-13T23:00:00Z'),
    )
    expect(verdict).toEqual({ kind: 'waiting' })
  })

  it('never calls a better number a regression', () => {
    const observations = [
      ...['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'].flatMap((d, i) =>
        day('first_pass_checks', `2026-12-${d}`, i % 2 === 0 ? [0, 0, 1] : [0, 1, 0]),
      ),
      ...after([1, 1, 1]),
    ]
    expect(
      configurationRegression(observations, INTEGRATED, new Date('2026-12-14T06:00:00Z')).kind,
    ).toBe('waiting')
  })

  it('reads an indicator that gets worse upwards, like the cost per delivery', () => {
    const cost = [
      ...['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'].flatMap((d, i) =>
        day('cost_per_delivery', `2026-12-${d}`, i % 2 === 0 ? [1, 1, 1] : [1, 2, 1]),
      ),
      ...['11', '12', '13'].flatMap((d) => day('cost_per_delivery', `2026-12-${d}`, [5, 6, 7])),
    ]
    const verdict = configurationRegression(cost, INTEGRATED, new Date('2026-12-14T06:00:00Z'))
    expect(verdict.kind === 'regressed' && verdict.regressions[0].metric).toBe('cost_per_delivery')
  })
})

describe('decideMonitorBreach', () => {
  const integratedAt = new Date('2026-12-10T12:00:00Z')
  const facts = {
    watch: { status: 'watching' as const, integratedAt },
    sentAt: new Date('2026-12-12T12:00:00Z'),
    windowSize: 30,
    breachCount: 17,
    breachingAfter: 17,
  }

  it('reverts when the breaching passes after the integration reach the threshold on their own', () => {
    expect(decideMonitorBreach(facts)).toEqual({ kind: 'revert', share: 17 / 30 })
  })

  it('reverts nothing when the passes before the integration made the breach', () => {
    expect(decideMonitorBreach({ ...facts, breachingAfter: 16 })).toEqual({
      kind: 'ignore',
      reason: 'before_integration',
    })
  })

  it('reverts nothing for a watch that is no longer watching', () => {
    for (const status of ['reverting', 'reverted', 'clear'] as const) {
      expect(decideMonitorBreach({ ...facts, watch: { status, integratedAt } })).toEqual({
        kind: 'ignore',
        reason: 'watch_closed',
      })
    }
  })

  it('reverts nothing for a breach sent before the integration or after the watch', () => {
    expect(decideMonitorBreach({ ...facts, sentAt: new Date('2026-12-10T11:00:00Z') })).toEqual({
      kind: 'ignore',
      reason: 'outside_window',
    })
    expect(decideMonitorBreach({ ...facts, sentAt: new Date('2026-12-24T12:00:00Z') })).toEqual({
      kind: 'ignore',
      reason: 'outside_window',
    })
  })
})

describe('outcomeMonitorThreshold', () => {
  it('compares a window of 30 with the bad rate of the days before the integration', () => {
    // p0 = 40 / 100 = 0.4, and k = 17 (see binomial.test.ts)
    expect(outcomeMonitorThreshold({ bad: 40, total: 100 })).toEqual({
      windowSize: 30,
      breachCount: 17,
      baselineRate: 0.4,
      baselineOutcomes: 100,
    })
    // p0 = 0.5 gives k = 20
    expect(outcomeMonitorThreshold({ bad: 30, total: 60 }).breachCount).toBe(20)
  })

  it('uses the fallback rate of 0.4 below 50 outcomes', () => {
    expect(outcomeMonitorThreshold({ bad: 45, total: 49 })).toEqual({
      windowSize: 30,
      breachCount: 17,
      baselineRate: 0.4,
      baselineOutcomes: 49,
    })
  })
})
