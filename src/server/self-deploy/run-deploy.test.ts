import { describe, expect, it } from 'vitest'

import { countOf } from './run-deploy'

describe('the unit of a self-deploy (#1188)', () => {
  it('reads the count of busy tasks, and refuses anything that is not one', () => {
    expect(countOf('3\n')).toBe(3)
    expect(countOf('0')).toBe(0)
    expect(() => countOf('')).toThrow(/could not be counted/)
    expect(() => countOf('ERROR: relation "task" does not exist')).toThrow(/could not be counted/)
  })
})
