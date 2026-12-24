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
