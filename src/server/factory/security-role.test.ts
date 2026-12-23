import { describe, expect, it } from 'vitest'

import { securityEffort } from './engine-models'
import { SECURITY_TOOLS, securityEfforts, securityOptions } from './security-role'

describe('security role', () => {
  it('always runs at the highest effort the engine lists', () => {
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max']
    expect(securityOptions(efforts, { model: 'opus' })?.effort).toBe(securityEffort(efforts))
    expect(securityOptions(efforts, { model: 'opus' })).toEqual({ model: 'opus', effort: 'high' })
    expect(securityOptions(['low', 'high'])).toBeUndefined()
  })
  it('does not run when the highest effort cannot be established', () => {
    expect(securityOptions([])).toBeUndefined()
  })
  it('has read-only tools and none that writes, runs or ignores', () => {
    for (const tool of SECURITY_TOOLS) {
      expect(tool).not.toMatch(/write|edit|bash|shell|exec|ignore|delete|patch/i)
    }
  })
})

describe('securityEfforts', () => {
  const catalog = {
    models: [
      { id: 'a', label: 'A', note: '', efforts: ['low', 'high', 'xhigh'] },
      { id: 'b', label: 'B', note: '', efforts: ['low', 'high'] },
    ],
    efforts: ['low', 'high', 'xhigh'],
  }
  it("takes the chosen model's levels", () => {
    expect(securityEfforts(catalog, 'a')).toEqual(['low', 'high', 'xhigh'])
  })
  it('offers no levels without a named model', () => {
    expect(securityEfforts(catalog)).toEqual([])
    expect(securityEfforts({ ...catalog, models: [] })).toEqual([])
    expect(securityOptions(catalog.efforts)).toBeUndefined()
  })
  it('offers none for an unknown model or engine, so the review does not run on a guess', () => {
    expect(securityEfforts(catalog, 'zzz')).toEqual([])
    expect(securityEfforts(undefined)).toEqual([])
  })
})
