import { expect, it } from 'vitest'
import { verdict, WINDOW } from './overlay-measure'
const base = {
  tasks: Array.from({ length: WINDOW }, (_, i) => i),
  autonomous: 1,
  sentBack: 0,
  red: 0,
  costUsd: 1,
}
it('defers an incomplete window and keeps ties without inventing missing costs', () => {
  expect(verdict(base, { ...base, tasks: [] })).toBeUndefined()
  expect(verdict(base, { ...base, costUsd: null })?.state).toBe('kept')
})
it.each([{ autonomous: 0.9 }, { sentBack: 0.1 }, { red: 0.1 }, { costUsd: 1.1 }])(
  'undoes a regression in %o',
  (change) => {
    expect(verdict(base, { ...base, ...change })).toMatchObject({
      state: 'undone',
      reason: expect.any(String),
    })
  },
)
