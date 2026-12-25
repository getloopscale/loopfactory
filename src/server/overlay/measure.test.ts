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
