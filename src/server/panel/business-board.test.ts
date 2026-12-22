import { describe, expect, it } from 'vitest'

import { requestProblem } from './business-board'

const base = { repository: 'paulo/app', kind: 'bug' as const, title: 'T', description: 'D' }

describe('what a request must say', () => {
  it('takes a title and a description of a known kind', () => {
    expect(requestProblem(base)).toBeUndefined()
    expect(requestProblem({ ...base, title: '  ' })).toContain('title')
    expect(requestProblem({ ...base, title: 'x'.repeat(201) })).toContain('title')
    expect(requestProblem({ ...base, description: ' ' })).toContain('description')
    expect(requestProblem({ ...base, description: 'x'.repeat(10_001) })).toContain('10,000')
    expect(requestProblem({ ...base, kind: 'other' as never })).toContain('unknown kind')
  })
})
