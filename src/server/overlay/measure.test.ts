import { it, expect } from 'vitest'
import { summarize, compare, WINDOW } from './measure'
const rows = Array.from({ length: WINDOW }, (_, id) => ({
  id,
  autonomous: true,
  sentBack: false,
  red: false,
  cost: 2,
}))
const before = summarize(rows)
it.each([{ autonomous: false }, { sentBack: true }, { red: true }, { cost: 3 }])(
  'undoes a regression in %o',
  (patch) => {
    const after = summarize(rows.map((row) => ({ ...row, ...patch })))
    expect(compare(before, after).state).toBe('undone')
  },
)
it('waits for complete evidence and never treats missing costs as zero', () => {
  expect(compare(before, summarize(rows.slice(1))).state).toBe('applied')
  expect(compare(summarize([]), before).state).toBe('applied')
  expect(summarize([{ ...rows[0], cost: null }]).cost).toBeNull()
  expect(compare(before, before).state).toBe('kept')
})
it.each([1, 9])('waits when only %i baseline tasks have settled', (count) => {
  const partial = summarize(rows.slice(0, count))
  expect(compare(partial, before).state).toBe('applied')
  expect(compare(partial, summarize(rows.map((row) => ({ ...row, red: true })))).state).toBe(
    'applied',
  )
})

it('returns stable codes for both waits and every regression', () => {
  expect(compare(summarize([]), before).reason).toBe('waitingBaseline')
  expect(compare(before, summarize([])).reason).toBe('waitingAfter')
  expect(compare(before, before).reason).toBe('stable')
  expect(
    compare(
      before,
      summarize(
        rows.map((row) => ({ ...row, autonomous: false, red: true, sentBack: true, cost: 4 })),
      ),
    ).reason,
  ).toBe('fewerReleases,moreReturns,moreRed,higherCost')
})

it('does not roll back equal costs summed in opposite task order', () => {
  const costs = rows.map((row, index) => ({ ...row, cost: index === 0 ? 1 : 0.1 }))
  const after = summarize(costs)
  const prior = summarize(costs.reverse())
  expect(compare(prior, after).state).toBe('kept')
})
