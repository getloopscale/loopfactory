import { expect, it } from 'vitest'
import { triggers, type Trigger } from '../../shared/repository-configuration'
import { decideIngress, type RoutedIntent } from './decide'
import { matches } from './triggers'

it('covers all accepted and routed intents plus polling', () => {
  const all: Record<RoutedIntent['kind'] | 'issue_labeled' | 'answer', boolean> = {
    issue_labeled: true,
    issue_unlabeled: true,
    issue_closed: true,
    issue_reopened: true,
    issue_comment_created: true,
    answer: true,
    pull_request_comment_created: true,
    pull_request_review_submitted: true,
    pull_request_review_comment_created: true,
    pull_request_to_review: true,
    check_suite_completed: true,
    check_run_completed: true,
  }
  expect([...triggers].sort()).toEqual(Object.keys(all).sort())
})
it('restricts missing associations only when a filter is set', () => {
  expect(matches()).toBe(true)
  expect(matches({ enabled: true, associations: ['OWNER'] })).toBe(false)
  expect(matches({ enabled: true, associations: [] })).toBe(true)
})
it('can disable each routed event independently', () => {
  const repository = { full_name: 'o/r' }
  const issue = { number: 2, title: 'x' }
  const sender = { login: 'x' }
  const comment = { id: 1, user: sender, author_association: 'OWNER' }
  const pull_request = {
    number: 2,
    title: 'x',
    user: sender,
    author_association: 'OWNER',
    head: { ref: 'x', sha: 'a', repo: repository },
    base: { ref: 'main' },
  }
  const cases: [Trigger, string, string, object][] = [
    ['issue_labeled', 'issues', 'labeled', { issue, label: { name: 'factory' } }],
    ['issue_unlabeled', 'issues', 'unlabeled', { issue, label: { name: 'factory' } }],
    ['issue_closed', 'issues', 'closed', { issue }],
    ['issue_reopened', 'issues', 'reopened', { issue }],
    ['issue_comment_created', 'issue_comment', 'created', { issue, comment }],
    [
      'pull_request_comment_created',
      'issue_comment',
      'created',
      { issue: { ...issue, pull_request }, comment },
    ],
    [
      'pull_request_review_submitted',
      'pull_request_review',
      'submitted',
      { pull_request, review: comment },
    ],
    [
      'pull_request_review_comment_created',
      'pull_request_review_comment',
      'created',
      { pull_request, comment },
    ],
    ['pull_request_to_review', 'pull_request', 'opened', { number: 2, pull_request }],
    [
      'check_run_completed',
      'check_run',
      'completed',
      { check_run: { head_sha: 'a', name: 'x', conclusion: 'success' } },
    ],
    [
      'check_suite_completed',
      'check_suite',
      'completed',
      { check_suite: { head_sha: 'a', conclusion: 'success' } },
    ],
  ]
  for (const [key, event, action, data] of cases) {
    const payload = { repository, sender, action, ...data }
    expect(decideIngress(event, payload).code).toBe(key)
    expect(decideIngress(event, payload, { [key]: { enabled: false } }).code).toBe(
      'trigger_disabled',
    )
  }
})
