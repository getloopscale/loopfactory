import { describe, expect, it } from 'vitest'

import { promptRevision, type RevisionRow } from './prompt-revision'

const instructions = (id: number, value: object, state: RevisionRow['state'] = 'previous') => ({
  id,
  section: 'instructions',
  state,
  value,
})
const overlay = (id: number, value: object, state: RevisionRow['state'] = 'active') => ({
  id,
  section: 'overlay',
  state,
  value,
})

describe('promptRevision', () => {
  it('is 0 for a role the owner never gave instructions to', () => {
    expect(promptRevision('builder', [])).toBe(0)
    expect(promptRevision('builder', [instructions(3, { reviewer: 'be strict' })])).toBe(0)
  })

  it('grows with each change of the role, and not with a change of another role', () => {
    const rows = [
      instructions(3, { builder: 'one' }),
      instructions(5, { builder: 'one', reviewer: 'strict' }),
      instructions(9, { builder: 'two', reviewer: 'strict' }, 'active'),
    ]
    expect(promptRevision('builder', rows.slice(0, 1))).toBe(3)
    expect(promptRevision('builder', rows.slice(0, 2))).toBe(3)
    expect(promptRevision('reviewer', rows.slice(0, 2))).toBe(5)
    expect(promptRevision('builder', rows)).toBe(9)
    expect(promptRevision('builder', [...rows].reverse())).toBe(9)
  })

  it('counts an overlay that changes the role, as a run appends it', () => {
    const rows = [
      instructions(3, { builder: 'one' }, 'active'),
      overlay(4, { instructions: { reviewer: 'more' } }, 'previous'),
      overlay(6, { instructions: { builder: 'more' } }),
    ]
    expect(promptRevision('builder', rows.slice(0, 2))).toBe(3)
    expect(promptRevision('builder', rows)).toBe(6)
  })

  it('ignores rows that were never in force, and other sections', () => {
    const rows = [
      instructions(3, { builder: 'one' }, 'active'),
      instructions(4, { builder: 'two' }, 'pending'),
      instructions(5, { builder: 'three' }, 'failed'),
      instructions(6, { builder: 'four' }, 'superseded'),
      { id: 7, section: 'triggers', state: 'active' as const, value: {} },
    ]
    expect(promptRevision('builder', rows)).toBe(3)
  })

  it('moves back to a revision of its own when the role loses its instructions', () => {
    const rows = [instructions(3, { builder: 'one' }), instructions(8, {}, 'active')]
    expect(promptRevision('builder', rows)).toBe(8)
  })
})
