import { it, expect } from 'vitest'
import { summarize, comparison } from './overlay-measure'

const rows = Array.from({ length: 10 }, (_, id) => ({
  id,
  released: true,
  sentBack: false,
  red: false,
  cost: 1,
}))
const baseline = summarize(rows)
it('waits for a baseline and a full subsequent window', () => {
  expect(comparison(summarize(rows.slice(0, 4)), baseline)).toBeUndefined()
  expect(comparison(baseline, summarize(rows.slice(0, 9)))).toBeUndefined()
  expect(comparison(summarize(rows.slice(0, 5)), baseline)?.state).toBe('kept')
})
it('undoes a regression in any comparable measure and leaves unknown costs unknown', () => {
  for (const worse of [{ released: false }, { sentBack: true }, { red: true }, { cost: 3 }]) {
    const after = summarize([{ ...rows[0], ...worse }, ...rows.slice(1)])
    expect(comparison(baseline, after)?.state).toBe('undone')
  }
  const unknown = summarize([{ ...rows[0], cost: null }, ...rows.slice(1)])
  expect(unknown.cost).toBeNull()
  expect(comparison(unknown, baseline)?.state).toBe('kept')
})

it('keeps equal fractional costs across different sample sizes and previously stored means', () => {
  const charges = rows.map((row) => ({ ...row, cost: 0.7 }))
  const before = summarize(charges.slice(0, 5))
  const after = summarize(charges)
  expect(comparison(before, after)?.state).toBe('kept')
  expect(after.cost).toBe(0.7)
  expect(comparison(before, { ...after, cost: 0.7000000000000001 })?.state).toBe('kept')
  expect(comparison(before, { ...after, cost: 0.700001 })?.decision).toBe('higher_cost')
})

it('preserves a fractional microdollar increase in the mean across ten tasks', () => {
  const after = summarize([{ ...rows[0], cost: 1.000001 }, ...rows.slice(1)])
  expect(after.cost).toBe(1.0000001)
  expect(comparison(baseline, after)?.decision).toBe('higher_cost')
})

it('compares fractional microdollars in stored window means', () => {
  expect(comparison(baseline, { ...baseline, cost: 1.0000001 })?.decision).toBe('higher_cost')
})
