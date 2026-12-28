import { describe, expect, it } from 'vitest'

import { binomialTail, breachCount } from './binomial'

describe('binomialTail', () => {
  it('matches values computed by hand', () => {
    // (C(10,8) + C(10,9) + C(10,10)) / 2^10 = (45 + 10 + 1) / 1024
    expect(binomialTail(10, 0.5, 8)).toBeCloseTo(56 / 1024, 12)
    // n = 30, p = 0.4: the sums of C(30,i) 0.4^i 0.6^(30-i) for i >= 16 and i >= 17
    expect(binomialTail(30, 0.4, 16)).toBeCloseTo(0.097057, 5)
    expect(binomialTail(30, 0.4, 17)).toBeCloseTo(0.048112, 5)
  })

  it('is 1 at or below zero and 0 past n', () => {
    expect(binomialTail(30, 0.4, 0)).toBe(1)
    expect(binomialTail(30, 0.4, 31)).toBe(0)
  })
})

describe('breachCount', () => {
  it('is the smallest k whose tail is at most alpha', () => {
    // P(X >= 16) = 0.0971 > 0.05 and P(X >= 17) = 0.0481 <= 0.05
    expect(breachCount(30, 0.4, 0.05)).toBe(17)
    // P(X >= 19) = 0.1002 and P(X >= 20) = 0.0494
    expect(breachCount(30, 0.5, 0.05)).toBe(20)
    // P(X >= 6) = 0.0732 and P(X >= 7) = 0.0258
    expect(breachCount(30, 0.1, 0.05)).toBe(7)
  })

  it('is 1 for a rate of zero and n for a rate of one', () => {
    expect(breachCount(30, 0, 0.05)).toBe(1)
    expect(breachCount(30, 1, 0.05)).toBe(30)
  })
})
