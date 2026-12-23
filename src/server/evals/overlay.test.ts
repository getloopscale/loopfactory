import { expect, it } from 'vitest'
import { EMPTY_EXTRAS } from '../../shared/overlay'
import { candidateKey, requireCoverage } from './overlay'

it('binds a pass to the proposal, its repository and the effective configuration', () => {
  const before = { ...EMPTY_EXTRAS, checks: null, fixes: [], runLimitMinutes: null }
  const after = { ...before, instructions: { builder: 'Use fixtures' } }
  const row = { id: 1, repositoryId: 2, before, after }
  const key = candidateKey(row)
  for (const patch of [
    { id: 2 },
    { repositoryId: 3 },
    { before: after },
    { after: { ...after, instructions: { builder: 'Changed' } } },
  ]) {
    expect(candidateKey({ ...row, ...patch })).not.toBe(key)
  }
})

it('refuses unexercised roles, skill changes, commands and limits even when the quick cases passed', () => {
  const before = { ...EMPTY_EXTRAS, checks: null, fixes: [], runLimitMinutes: null }
  const after = {
    ...before,
    instructions: { merger: 'Merge', security: 'Check', lens: 'Look' },
    skills: ['builder' as const],
    fixes: ['format'],
    extraChecks: [{ name: 'lint', command: 'lint' }],
    costLimitUsd: 1,
    runLimitMinutes: 100,
  }
  const all = [
    'merger',
    'security',
    'lens',
    'builder',
    'fixes',
    'extraChecks',
    'costLimitUsd',
    'runLimitMinutes',
  ]
  for (const missing of all)
    expect(() =>
      requireCoverage({ before, after }, new Set(all.filter((k) => k !== missing))),
    ).toThrow(missing)
  expect(() => requireCoverage({ before, after }, new Set(all))).not.toThrow()
})
