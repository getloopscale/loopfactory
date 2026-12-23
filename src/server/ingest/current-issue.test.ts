import { describe, expect, it } from 'vitest'

import { askedOf, currentIssueOf, staleReason, stillSays, type CurrentIssue } from './current-issue'
import { decideIngress } from './decide'

const issue = (action: string, extra: object = {}) => ({
  action,
  issue: { number: 7, title: 'Fix it', labels: [{ name: 'factory' }] },
  repository: { full_name: 'paulo/app' },
  sender: { login: 'alice' },
  ...extra,
})

const open = (labels: string[] = ['factory']): CurrentIssue => ({ state: 'open', labels })
const closed = (labels: string[] = ['factory']): CurrentIssue => ({ state: 'closed', labels })

describe('askedOf', () => {
  it('names the work of a labeled or opened issue', () => {
    const taken = { repository: 'paulo/app', issueNumber: 7, asked: 'work' }
    expect(
      askedOf(decideIngress('issues', issue('labeled', { label: { name: 'factory' } }))),
    ).toEqual(taken)
    expect(askedOf(decideIngress('issues', issue('opened')))).toEqual(taken)
  })

  it('names a close and the factory label leaving', () => {
    expect(askedOf(decideIngress('issues', issue('closed')))).toMatchObject({
      asked: 'issue_closed',
    })
    const unlabeled = issue('unlabeled', { label: { name: 'factory' } })
    expect(askedOf(decideIngress('issues', unlabeled))).toMatchObject({ asked: 'issue_unlabeled' })
  })

  it('asks nothing of a reopen, another label or another event', () => {
    expect(askedOf(decideIngress('issues', issue('reopened')))).toBeUndefined()
    expect(
      askedOf(decideIngress('issues', issue('labeled', { label: { name: 'bug' } }))),
    ).toBeUndefined()
    expect(askedOf(decideIngress('push', {}))).toBeUndefined()
  })
})

describe('stillSays', () => {
  it('takes work only for an issue open with the factory label', () => {
    expect(stillSays('work', open())).toBe(true)
    expect(stillSays('work', closed())).toBe(false)
    expect(stillSays('work', open(['bug']))).toBe(false)
  })

  it('cancels for a close only when the issue is still closed', () => {
    expect(stillSays('issue_closed', closed())).toBe(true)
    expect(stillSays('issue_closed', open())).toBe(false)
  })

  it('cancels for a removed label only when the issue still lacks it', () => {
    expect(stillSays('issue_unlabeled', open(['bug']))).toBe(true)
    expect(stillSays('issue_unlabeled', closed([]))).toBe(true)
    expect(stillSays('issue_unlabeled', open())).toBe(false)
  })
})

describe('staleReason', () => {
  it('says what the issue is now and what was not done', () => {
    expect(staleReason('issue_unlabeled', 7, open())).toBe(
      'issue #7 is now open, with the "factory" label: nothing is cancelled',
    )
    expect(staleReason('work', 7, closed([]))).toBe(
      'issue #7 is now closed, without the "factory" label: no task is taken',
    )
  })
})

describe('currentIssueOf', () => {
  it('keeps the state and labels GitHub answered', () => {
    const read = { number: 7, title: 't', body: '', labels: ['factory'], state: 'closed' as const }
    expect(currentIssueOf('paulo/app', read)).toEqual(closed())
  })

  it('refuses a read that does not say whether the issue is open', () => {
    expect(() =>
      currentIssueOf('paulo/app', { number: 7, title: 't', body: '', labels: [] }),
    ).toThrow('GitHub did not say whether paulo/app#7 is open')
  })
})

it('confirms either configured intake label and withdraws only after both leave', () => {
  expect(stillSays('work', open(['ready']), 'ready')).toBe(true)
  expect(stillSays('issue_unlabeled', open(['factory']), 'ready')).toBe(false)
  expect(stillSays('issue_unlabeled', open(['ready']), 'ready')).toBe(false)
  expect(stillSays('issue_unlabeled', open([]), 'ready')).toBe(true)
})
