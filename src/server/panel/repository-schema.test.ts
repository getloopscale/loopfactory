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

it('accepts optional bounded cost limits', () => {
  for (const value of [undefined, null, 0.01, 8.5])
    expect(repositoryPatchSchema.safeParse({ costLimitUsd: value }).success).toBe(true)
  for (const value of [0, -1, Infinity, 1e7])
    expect(repositoryPatchSchema.safeParse({ costLimitUsd: value }).success).toBe(false)
})
