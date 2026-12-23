import { describe, expect, it } from 'vitest'

import { FOLLOW_UP_SUBMISSION } from '../../shared/business-board'

import {
  followUpSubmission,
  markedFor,
  personOf,
  requestMarker,
  requestProblem,
} from './business-board'

const base = {
  submissionId: '00000000-0000-4000-8000-000000000001',
  repository: 'paulo/app',
  kind: 'bug' as const,
  title: 'T',
  description: 'D',
}

describe('what a request must say', () => {
  it('takes a title and a description of a known kind', () => {
    expect(requestProblem(base)).toBeUndefined()
    expect(requestProblem({ ...base, title: '  ' })).toContain('title')
    expect(requestProblem({ ...base, title: 'x'.repeat(201) })).toContain('title')
    expect(requestProblem({ ...base, description: ' ' })).toContain('description')
    expect(requestProblem({ ...base, description: 'x'.repeat(10_001) })).toContain('10,000')
    expect(requestProblem({ ...base, kind: 'other' as never })).toContain('unknown kind')
  })

  it('is named by a UUID, so the form can never claim the submission of a follow-up first (#1194)', () => {
    const followUp = followUpSubmission(3, 0)
    expect(followUp).toMatch(FOLLOW_UP_SUBMISSION)
    expect(requestProblem({ ...base, submissionId: followUp })).toContain('UUID')
    expect(requestProblem({ ...base, submissionId: 'anything' })).toContain('UUID')
    expect('00000000-0000-4000-8000-000000000001').not.toMatch(FOLLOW_UP_SUBMISSION)
  })
})

describe('who a request is recorded for', () => {
  it('is the person whatever their role, and nobody for the owner or a stranger', () => {
    expect(personOf({ id: 'person:7', role: 'pm' })).toBe(7)
    expect(personOf({ id: 'person:1', role: 'requester' })).toBe(1)
    expect(personOf({ id: 'owner', role: 'owner' })).toBeNull()
    expect(personOf({ id: 'service:x', role: 'pm' })).toBeNull()
    expect(personOf(undefined)).toBeNull()
  })
})

describe('what tells a refusal of GitHub from an unknown outcome', () => {
  it('is a 4xx answer or the rate limit, never a 5xx or a dropped connection', async () => {
    const { RateLimited } = await import('../github/rate-limit')
    const { refusedByGithub } = await import('./business-board')
    expect(refusedByGithub(new Error('GitHub answered 422 creating an issue on o/r: x'))).toBe(true)
    expect(refusedByGithub(Object.create(RateLimited.prototype) as Error)).toBe(true)
    expect(refusedByGithub(new Error('GitHub answered 502 creating an issue'))).toBe(false)
    expect(refusedByGithub(new Error('fetch failed'))).toBe(false)
    expect(refusedByGithub('GitHub answered 404')).toBe(false)
  })
})

describe('the mark of a submission (#1194)', () => {
  const id = followUpSubmission(12, 1)
  it('is the last line of the body, as the factory writes it', () => {
    expect(markedFor(`note\n\n---\n_From the board._\n${requestMarker(id)}`, id)).toBe(true)
    expect(markedFor(`note\r\n${requestMarker(id)}\r\n\n`, id)).toBe(true)
  })

  it('is never a mark quoted above it, nor the mark of another submission', () => {
    expect(markedFor(`${requestMarker(id)}\nmore text\n${requestMarker('x')}`, id)).toBe(false)
    expect(markedFor(requestMarker(followUpSubmission(12, 10)), id)).toBe(false)
    expect(markedFor(`${requestMarker(id)} and more`, id)).toBe(false)
  })
})
