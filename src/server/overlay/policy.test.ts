import { expect, it } from 'vitest'
import { EMPTY_EXTRAS } from '../../shared/overlay'
import { adjust, needsEvaluation, reverse } from './policy'
const base = { ...EMPTY_EXTRAS, checks: null, fixes: [], runLimitMinutes: null }
it('preserves the default check and refuses replacements, removals, gate edits and network changes', () => {
  const test = { name: 'test', command: 'npm test' }
  const lint = { name: 'lint', command: 'npm run lint' }
  for (const change of [
    { checks: [] },
    { checks: [{ ...test, command: 'true' }] },
    { integrationChecks: [] },
    { reviewer: null },
    { riskPatterns: [] },
    { egress: ['example.org'] },
    { review: false },
    { extraChecks: [test] },
    { instructions: { unknown: 'x' } },
  ])
    expect(adjust(base, change)).toBeTypeOf('string')
  expect(adjust(base, { checks: [test, lint] })).toEqual({ ...base, extraChecks: [lint] })
  expect(adjust({ ...base, extraChecks: [lint] }, { extraChecks: [] })).toMatch(/remove/)
})
it('undo preserves other roles and refuses to overwrite a later edit', () => {
  const after = { ...base, instructions: { builder: 'one' } }
  expect(
    reverse({ ...after, instructions: { builder: 'one', planner: 'two' } }, base, after).restored,
  ).toEqual({ ...base, instructions: { planner: 'two' } })
  expect(reverse({ ...after, instructions: { builder: 'two' } }, base, after).conflicts).toEqual([
    'builder',
  ])
})
it('treats factory aliases as agent configuration', () => {
  expect(needsEvaluation('PauloHenriqueVN/AIFACTORY', { instructions: { builder: 'x' } })).toBe(
    true,
  )
  expect(needsEvaluation('someone/app', { instructions: { builder: 'x' } })).toBe(false)
})

it('preserves a later explicit choice even if it repeats the regressed value', () => {
  const before = { ...base, runLimitMinutes: 60 }
  const after = { ...base, runLimitMinutes: 80 }
  const other = { ...base, runLimitMinutes: 90 }
  const later = [
    { before: after, after: other, state: 'kept' },
    { before: other, after, state: 'kept' },
  ]
  expect(reverse(after, before, after, [], later).restored).toEqual(after)
})
