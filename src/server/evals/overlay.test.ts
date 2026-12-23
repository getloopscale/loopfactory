import { expect, it } from 'vitest'
import { EMPTY_EXTRAS } from '../../shared/overlay'
import { candidateKey } from './overlay'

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
