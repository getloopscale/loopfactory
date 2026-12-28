import { describe, expect, it } from 'vitest'

import { configurationRegression } from './config-watch'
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
