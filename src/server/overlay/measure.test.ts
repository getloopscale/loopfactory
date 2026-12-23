import { expect, it } from 'vitest'
import { compare, summarize, WINDOW } from './measure'
const good = { id: 1, autonomous: true, sent_back: false, red: false, cost: 1 }
const before = summarize([good])
it('compares rates and known cost per task only after a complete window', () => {
  const rows = Array.from({ length: WINDOW }, (_, id) => ({ ...good, id }))
  expect(compare(before, summarize(rows.slice(1)))).toBeUndefined()
  expect(compare(summarize([]), summarize(rows))).toBeUndefined()
  const after = summarize(
    rows.map((r) => ({
      ...r,
      autonomous: false,
      sent_back: true,
      red: true,
      cost: r.id === 0 ? null : 2,
    })),
  )
  expect(after).toMatchObject({ autonomous: 0, sentBack: 1, red: 1, costUsd: 2, unknownCosts: 1 })
  expect(compare(before, after)?.reason).toMatch(/autonomous.*send-backs.*red checks.*cost/)
  expect(compare(before, summarize(rows))?.state).toBe('kept')
})
