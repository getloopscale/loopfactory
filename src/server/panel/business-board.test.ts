import { describe, expect, it } from 'vitest'

import { reviewMarked } from './business-review'
import { boardWaivers, ownerCorrection, personOf, requestProblem } from './business-board'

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
})

describe('who a request is recorded for', () => {
  it('is the person whatever their role, and nobody for the owner or a stranger', () => {
    expect(personOf({ id: 'person:7', role: 'pm' })).toBe(7)
    expect(personOf({ id: 'person:1', role: 'requester' })).toBe(1)
    expect(personOf({ id: 'person:9', role: 'viewer' })).toBe(9)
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

it('recognizes only a unique final live review footer', () => {
  const footer = '<!-- loopfactory:live-review:abc -->'
  expect(reviewMarked('note\n\n' + footer, 'abc')).toBe(true)
  for (const body of ['note ' + footer, footer + '\n\n' + footer, 'note\n\n' + footer + '\nother'])
    expect(reviewMarked(body, 'abc')).toBe(false)
})

it('recognizes a request marker only on the final line after an edit', async () => {
  const { appendToIssueBody, requestMarker, requestMarked } =
    await import('../factory/request-marker')
  expect(
    reviewMarked(
      appendToIssueBody('Details\n\n<!-- loopfactory:live-review:abc -->', 'Scope'),
      'abc',
    ),
  ).toBe(true)
  const marker = requestMarker('plan:1:2')
  const body = 'Description\r\n' + marker
  expect(requestMarked(body, 'plan:1:2')).toBe(true)
  expect(requestMarked('quoted ' + marker, 'plan:1:2')).toBe(false)
  expect(requestMarked(body + '\nmore', 'plan:1:2')).toBe(false)
  expect(appendToIssueBody(body, 'more')).toBe('Description\n\nmore\n' + marker)
})

describe('which board answer is an owner correction (#1649)', () => {
  const agent = { origin: 'agent' as const }
  const owner = { owner: true, fromChat: false }

  it('takes an owner answer that changes acceptance or waives a deleted test, and nothing else', () => {
    expect(ownerCorrection(agent, { ...owner, changesAcceptance: true })).toBe(true)
    expect(ownerCorrection(agent, { ...owner, waives: ['tests/a.sh'] })).toBe(true)
    expect(ownerCorrection(agent, owner)).toBe(false)
    expect(ownerCorrection(agent, { owner: false, fromChat: false })).toBe(false)
    expect(ownerCorrection({ origin: 'readiness' }, { ...owner, changesAcceptance: true })).toBe(
      false,
    )
  })

  it('refuses a change of acceptance from anyone but the owner, or through the chat agent', () => {
    for (const by of [
      { owner: false, fromChat: false },
      { owner: true, fromChat: true },
    ])
      expect(() => ownerCorrection(agent, { ...by, changesAcceptance: true })).toThrow(
        'only the owner',
      )
  })
})

describe('who may waive a deleted test file with an answer (#1642)', () => {
  const owner = { owner: true, fromChat: false }

  it('records the test files the owner waives on the board, once each', () => {
    expect(
      boardWaivers(
        ['infra/tests/livetest/dogfood/preflight.sh', 'src/a.test.ts', 'src/a.test.ts'],
        owner,
      ),
    ).toEqual(['infra/tests/livetest/dogfood/preflight.sh', 'src/a.test.ts'])
    expect(boardWaivers(undefined, owner)).toBeUndefined()
    expect(boardWaivers([], { owner: false, fromChat: true })).toBeUndefined()
  })

  it('refuses a waiver from anyone but the owner, or through the chat agent', () => {
    expect(() => boardWaivers(['tests/a.sh'], { owner: false, fromChat: false })).toThrow(
      'only the owner',
    )
    expect(() => boardWaivers(['tests/a.sh'], { owner: true, fromChat: true })).toThrow(
      'only the owner',
    )
  })

  it('refuses a path that is not a test file, and too many paths', () => {
    expect(() => boardWaivers(['src/a.ts'], owner)).toThrow('is not a test file')
    expect(() =>
      boardWaivers(
        Array.from({ length: 21 }, (_, i) => `tests/${i}.sh`),
        owner,
      ),
    ).toThrow('at most 20')
  })
})
