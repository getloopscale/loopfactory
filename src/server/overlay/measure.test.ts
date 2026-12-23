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

it('does not undo an equal mean cost because of floating point summation', () => {
  const first = summarize([
    { ...good, cost: 0.7 },
    { ...good, cost: 0.1 },
  ])
  const after = summarize(
    Array.from({ length: WINDOW }, (_, id) => ({ ...good, id, cost: id % 2 ? 0.2 : 0.6 })),
  )
  expect(first.costUsd).toBe(0.4)
  expect(after.costUsd).toBe(0.4)
  expect(compare(first, after)?.state).toBe('kept')
})

it('retains changes smaller than a millionth of a dollar in the mean', () => {
  const after = summarize(
    Array.from({ length: WINDOW }, (_, id) => ({ ...good, id, cost: 1.0000002 })),
  )
  expect(after.costUsd).toBe(1.0000002)
  expect(compare(before, after)?.state).toBe('undone')
})
