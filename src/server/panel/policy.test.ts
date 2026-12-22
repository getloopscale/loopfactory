import { describe, expect, it } from 'vitest'

import { ownerOnly, ownerOnlyWith } from './policy'

describe('ownerOnly, which guards the artifact route', () => {
  it('refuses a request with no owner session', () => {
    expect(ownerOnly({ subject: undefined } as never)).toMatchObject({ allowed: false })
  })
  it('lets the owner through', () => {
    expect(ownerOnly({ subject: { id: 'owner' } } as never)).toBe(true)
  })
})

describe('ownerOnly while a self-deploy holds its gate (#1188)', () => {
  it('lets nobody through, the owner neither, and says why', () => {
    expect(ownerOnlyWith(() => true)({ subject: { id: 'owner' } } as never)).toEqual({
      allowed: false,
      reason:
        'production is being deployed; the panel is back once the release serves or is rolled back',
    })
    expect(ownerOnlyWith(() => false)({ subject: { id: 'owner' } } as never)).toBe(true)
  })
})
