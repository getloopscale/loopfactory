import { expect, it } from 'vitest'

import type { Finding, ReviewVerdict } from './review'
import { ReviewHistory } from './review-disagreement'

const changes = (...findings: Finding[]): ReviewVerdict => ({
  verdict: 'changes',
  summary: 'fix',
  findings,
})
const limit: Finding = { severity: 'major', file: 'api.ts', issue: 'limit request size' }
const remove: Finding = {
  ...limit,
  issue: 'remove limits',
  conflictsWith: 'security-1-1',
  why: 'breaks the API',
}

it('keeps a blocking request across approvals and labels both sides', () => {
  const history = new ReviewHistory('security')
  expect(history.prompt()).toBe('')
  history.record(changes({ ...limit, severity: 'minor', issue: 'optional' }, limit))
  history.record({ verdict: 'approve', findings: [], summary: 'fixed' })
  expect(history.prompt()).toContain('security-2 approve')
  expect(history.prompt()).not.toContain('optional')
  expect(history.prompt()).toContain('conflictsWith')
  expect(history.disagreement(changes(remove))).toContain(
    'security reviewer requested “api.ts: limit request size”',
  )
  expect(history.disagreement(changes(remove))).toContain(
    'code reviewer requests “api.ts: remove limits”',
  )
})

it('requires a blocking request citing the opposing reviewer, even on the same file', () => {
  const history = new ReviewHistory('code')
  history.record(changes(remove))
  expect(history.disagreement(changes(limit))).toBeUndefined()
  expect(history.disagreement(changes(remove))).toBeUndefined()
  const cited = { ...limit, conflictsWith: 'code-1-1', why: 'cannot leave it unbounded' }
  expect(history.disagreement(changes({ ...cited, severity: 'minor' }))).toBeUndefined()
  expect(history.disagreement(changes({ ...cited, conflictsWith: 'code-1-2' }))).toBeUndefined()
  expect(history.disagreement(changes(cited))).toContain('security reviewer requests')
})

it('rejects references to requests no longer shown', () => {
  const history = new ReviewHistory('security')
  for (let i = 0; i < 17; i++) history.record(changes(limit))
  expect(history.prompt()).not.toContain('security-1-1')
  expect(history.disagreement(changes(remove))).toBeUndefined()
})
