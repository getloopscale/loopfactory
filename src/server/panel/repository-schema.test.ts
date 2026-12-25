import { describe, expect, it } from 'vitest'

import { repositoryPatchSchema } from './repository-schema'

const parse = (runLimitMinutes: unknown) => repositoryPatchSchema.safeParse({ runLimitMinutes })

describe('runLimitMinutes', () => {
  it('accepts a value in range, and null to clear it', () => {
    expect(parse(150).success).toBe(true)
    expect(parse(50).success).toBe(true)
    expect(parse(240).success).toBe(true)
    expect(parse(null).success).toBe(true)
  })
  it('refuses a value outside the range, or one that is not a whole number', () => {
    expect(parse(49).success).toBe(false)
    expect(parse(241).success).toBe(false)
    expect(parse(90.5).success).toBe(false)
  })
})

describe('fixes', () => {
  it('accepts a list of commands and bounds it like checks', () => {
    expect(repositoryPatchSchema.safeParse({ fixes: ['pnpm prettier --write .'] }).success).toBe(
      true,
    )
    expect(repositoryPatchSchema.safeParse({ fixes: Array(21).fill('x') }).success).toBe(false)
    expect(repositoryPatchSchema.safeParse({ fixes: ['x'.repeat(601)] }).success).toBe(false)
  })
})

describe('delivery (#1550)', () => {
  const delivery = (value: unknown) => repositoryPatchSchema.safeParse({ delivery: value })

  it('accepts a delivery of integrate or pull_request', () => {
    expect(delivery('integrate').success).toBe(true)
    expect(delivery('pull_request').success).toBe(true)
    expect(repositoryPatchSchema.safeParse({}).success).toBe(true)
  })

  it('refuses an unknown one, and null', () => {
    expect(delivery('merge').success).toBe(false)
    expect(delivery(null).success).toBe(false)
  })
})
