import { expect, it } from 'vitest'
import { compare, summarize, WINDOW } from './overlay-measure'
const good = Array.from({ length: WINDOW }, (_, id) => ({
  id,
  released: true,
  sentBack: false,
  red: false,
  cost: 1,
}))
const before = summarize(good)
it.each([{ released: false }, { sentBack: true }, { red: true }, { cost: 2 }])(
  'undoes a regression in %j',
  (change) => {
    const after = summarize(good.map((r, i) => (i === 0 ? { ...r, ...change } : r)))
    expect(compare(before, after)?.state).toBe('undone')
    expect(compare(after, before)?.state).toBe('kept')
  },
)
it('waits for complete windows and never counts missing cost as zero', () => {
  const partial = summarize(good.slice(1))
  expect(compare(partial, before)).toBeUndefined()
  expect(compare(before, partial)).toBeUndefined()
  const unknown = summarize(good.map((r) => ({ ...r, cost: null })))
  expect(unknown.cost).toBeNull()
  expect(compare(unknown, before)?.state).toBe('kept')
})
