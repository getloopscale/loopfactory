import { describe, expect, it } from 'vitest'

import { codexCost } from './codex-cost'

describe('codexCost', () => {
  const usage = {
    model: 'gpt-6.1-terra',
    tokensIn: 2_000_000,
    tokensCached: 1_000_000,
    tokensOut: 100_000,
  }
  it('prices cached input only once and uses the selected model', () => {
    expect(codexCost(usage)).toBeCloseTo(1.55)
    expect(codexCost({ ...usage, model: 'gpt-6.2-sol' })).toBeCloseTo(3.1)
  })
  it('distinguishes zero use from invalid counts', () => {
    expect(codexCost({ ...usage, tokensIn: 0, tokensCached: 0, tokensOut: 0 })).toBe(0)
    expect(codexCost({ ...usage, tokensIn: 1 })).toBeUndefined()
    expect(codexCost({ ...usage, tokensOut: -1 })).toBeUndefined()
  })
})
