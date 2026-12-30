import { describe, expect, it } from 'vitest'

import { decideIngress, missingRoutedEvents, ROUTED_EVENTS, type RoutedIntent } from './decide'
import { issueTextHash } from '../factory/issue-trust'
import { notReviewed } from './record'

const repository = { full_name: 'paulo/app' }
const issue = (labels: string[] = []) => ({
  number: 7,
  title: 'Fix the login redirect',
  labels: labels.map((name) => ({ name })),
})

describe('decideIngress', () => {
  it('takes an issue that receives the factory label', () => {
    const decision = decideIngress('issues', {
      action: 'labeled',
      label: { name: 'factory' },
      issue: issue(['factory']),
      repository,
    })
    expect(decision).toMatchObject({
      accept: true,
      code: 'issue_labeled',
      repository: 'paulo/app',
      issueNumber: 7,
      issueTitle: 'Fix the login redirect',
    })
  })

  it('carries the hash of the title and body that were labelled, an absent body as empty (#843)', () => {
    const labelled = (body?: string | null) =>
      decideIngress('issues', {
        action: 'labeled',
        label: { name: 'factory' },
        issue: { ...issue(['factory']), ...(body === undefined ? {} : { body }) },
        repository,
      })
    expect(labelled('Steps: 1. log in')).toMatchObject({
      accept: true,
      issueTextHash: issueTextHash('Fix the login redirect', 'Steps: 1. log in'),
    })
    expect(labelled(null)).toMatchObject({
      issueTextHash: issueTextHash('Fix the login redirect', ''),
    })
    expect(labelled()).toMatchObject({ issueTextHash: issueTextHash('Fix the login redirect', '') })
  })

  it('names who added the label, so a task started over says who started it', () => {
    const decision = decideIngress('issues', {
      action: 'labeled',
      label: { name: 'factory' },
      issue: issue(['factory']),
      repository,
      sender: { login: 'alice' },
    })
    expect(decision).toMatchObject({ accept: true, actorLogin: 'alice' })
  })

  it('takes a label delivery that names no sender, with nobody as who added it', () => {
    const decision = decideIngress('issues', {
      action: 'labeled',
      label: { name: 'factory' },
      issue: issue(['factory']),
      repository,
    })
    expect(decision).toMatchObject({ accept: true, actorLogin: null })
  })

  it('takes an issue opened already carrying the factory label', () => {
    const decision = decideIngress('issues', {
      action: 'opened',
      issue: issue(['bug', 'factory']),
      repository,
    })
    expect(decision).toMatchObject({ accept: true, issueNumber: 7 })
  })

  it('ignores another label, and says which one', () => {
    const decision = decideIngress('issues', {
      action: 'labeled',
      label: { name: 'bug' },
      issue: issue(['bug', 'factory']),
      repository,
    })
    expect(decision).toMatchObject({
      accept: false,
      code: 'label_not_factory',
      reason: 'label "bug" is not "factory"',
    })
  })

  it('ignores an issue opened without the label', () => {
    const decision = decideIngress('issues', { action: 'opened', issue: issue(), repository })
    expect(decision).toMatchObject({ accept: false, code: 'action_not_relevant' })
  })

  it('ignores events other than issues, keeping the repository when it is there', () => {
    expect(decideIngress('push', { repository })).toEqual({
      accept: false,
      code: 'event_not_issues',
      reason: 'event "push" is not "issues"',
      repository: 'paulo/app',
    })
  })

  it('refuses a payload that does not look like an issues event', () => {
    const decision = decideIngress('issues', { action: 'labeled' })
    expect(decision).toMatchObject({ accept: false, code: 'payload_invalid', repository: null })
  })
})

const actor = { login: 'alice' }
const comment = { id: 9001, user: actor, author_association: 'MEMBER' }
const pullRequest = { number: 12, head: { sha: 'abc1234' } }

/** One valid delivery per event the factory routes, with the intent it must come out as. */
const ROUTED: {
  event: string
  payload: Record<string, unknown>
  intent: Record<string, unknown>
}[] = [
  {
    event: 'issue_comment',
    payload: { action: 'created', issue: { number: 7 }, comment, repository },
    intent: {
      kind: 'issue_comment_created',
      repository: 'paulo/app',
      issueNumber: 7,
      commentId: 9001,
      actorLogin: 'alice',
      actorAssociation: 'MEMBER',
      actorIsBot: false,
      text: '',
    },
  },
  {
    event: 'issue_comment',
    payload: {
      action: 'created',
      issue: { number: 12, pull_request: { url: 'https://api.github.com/x' } },
      comment,
      repository,
    },
    intent: {
      kind: 'pull_request_comment_created',
      repository: 'paulo/app',
      pullRequestNumber: 12,
      pullRequestMerged: false,
      commentId: 9001,
      actorLogin: 'alice',
      actorAssociation: 'MEMBER',
      actorIsBot: false,
      text: '',
    },
  },
  {
    event: 'pull_request_review',
    payload: {
      action: 'submitted',
      review: { id: 77, user: actor, author_association: 'OWNER' },
      pull_request: pullRequest,
      repository,
    },
    intent: {
      kind: 'pull_request_review_submitted',
      repository: 'paulo/app',
      pullRequestNumber: 12,
      pullRequestMerged: false,
      reviewId: 77,
      reviewState: '',
      headSha: 'abc1234',
      actorLogin: 'alice',
      actorAssociation: 'OWNER',
      actorIsBot: false,
      text: '',
    },
  },
  {
    event: 'pull_request_review_comment',
    payload: { action: 'created', comment, pull_request: pullRequest, repository },
    intent: {
      kind: 'pull_request_review_comment_created',
      repository: 'paulo/app',
      pullRequestNumber: 12,
      pullRequestMerged: false,
      commentId: 9001,
      headSha: 'abc1234',
      actorLogin: 'alice',
      actorAssociation: 'MEMBER',
      actorIsBot: false,
      text: '',
    },
  },
  {
    event: 'issue_comment',
    payload: {
      action: 'created',
      issue: {
        number: 12,
        pull_request: { url: 'https://api.github.com/x', merged_at: '2026-12-30T15:38:50Z' },
      },
      comment,
      repository,
    },
    intent: {
      kind: 'pull_request_comment_created',
      repository: 'paulo/app',
      pullRequestNumber: 12,
      pullRequestMerged: true,
      commentId: 9001,
      actorLogin: 'alice',
      actorAssociation: 'MEMBER',
      actorIsBot: false,
      text: '',
    },
  },
  {
    event: 'pull_request_review',
    payload: {
      action: 'submitted',
      review: { id: 77, user: actor, author_association: 'OWNER' },
      pull_request: { ...pullRequest, merged_at: '2026-12-30T15:38:50Z' },
      repository,
    },
    intent: {
      kind: 'pull_request_review_submitted',
      repository: 'paulo/app',
      pullRequestNumber: 12,
      pullRequestMerged: true,
      reviewId: 77,
      reviewState: '',
      headSha: 'abc1234',
      actorLogin: 'alice',
      actorAssociation: 'OWNER',
      actorIsBot: false,
      text: '',
    },
  },
  {
    event: 'check_suite',
    payload: {
      action: 'completed',
      check_suite: { head_sha: 'abc1234', conclusion: 'success' },
      repository,
    },
    intent: {
      kind: 'check_suite_completed',
      repository: 'paulo/app',
      headSha: 'abc1234',
      conclusion: 'success',
    },
  },
  {
    event: 'check_run',
    payload: {
      action: 'completed',
      check_run: { name: 'test', head_sha: 'abc1234', conclusion: 'failure' },
      repository,
    },
    intent: {
      kind: 'check_run_completed',
      repository: 'paulo/app',
      headSha: 'abc1234',
      checkName: 'test',
      conclusion: 'failure',
    },
  },
  {
    event: 'issues',
    payload: {
      action: 'unlabeled',
      label: { name: 'factory' },
      issue: issue(),
      repository,
      sender: actor,
    },
    intent: {
      kind: 'issue_unlabeled',
      repository: 'paulo/app',
      issueNumber: 7,
      actorLogin: 'alice',
    },
  },
  {
    event: 'issues',
    payload: { action: 'closed', issue: issue(['factory']), repository, sender: actor },
    intent: {
      kind: 'issue_closed',
      repository: 'paulo/app',
      issueNumber: 7,
      actorLogin: 'alice',
    },
  },
  {
    event: 'issues',
    payload: { action: 'reopened', issue: issue(), repository, sender: actor },
    intent: {
      kind: 'issue_reopened',
      repository: 'paulo/app',
      issueNumber: 7,
      actorLogin: 'alice',
    },
  },
]

describe('what is written on a pull request', () => {
  const review = (user: Record<string, unknown>, body: string | null) =>
    decideIngress('pull_request_review', {
      action: 'submitted',
      review: { id: 77, user, author_association: 'OWNER', body },
      pull_request: pullRequest,
      repository,
    })

  it('carries the trimmed text, empty when the review has none', () => {
    expect(review(actor, '  misses the empty case \n')).toMatchObject({
      intent: { text: 'misses the empty case', actorIsBot: false },
    })
    expect(review(actor, null)).toMatchObject({ intent: { text: '' } })
  })

  it('carries the state of the review in lower case', () => {
    const state = (value: string) =>
      decideIngress('pull_request_review', {
        action: 'submitted',
        review: { id: 77, user: actor, author_association: 'OWNER', body: 'x', state: value },
        pull_request: pullRequest,
        repository,
      })
    expect(state('APPROVED')).toMatchObject({ intent: { reviewState: 'approved' } })
    expect(state('changes_requested')).toMatchObject({
      intent: { reviewState: 'changes_requested' },
    })
  })

  it('marks a bot by its type or its login', () => {
    expect(review({ login: 'x', type: 'Bot' }, 'a')).toMatchObject({ intent: { actorIsBot: true } })
    expect(review({ login: 'app[bot]' }, 'a')).toMatchObject({ intent: { actorIsBot: true } })
  })
})

describe('deliveries the factory routes without taking work', () => {
  it.each(ROUTED)('reads $event as $intent.kind', ({ event, payload, intent }) => {
    const decision = decideIngress(event, payload)
    expect(decision).toMatchObject({ accept: false, code: intent.kind, repository: 'paulo/app' })
    // Exactly these fields: the next phase reads the intent, never the payload.
    expect('intent' in decision && decision.intent).toEqual(intent)
    expect(decision.reason).not.toBe('')
  })

  it.each(ROUTED.filter((r) => r.event !== 'issues'))(
    'keeps the code it had for another action of $event',
    ({ event, payload }) => {
      expect(decideIngress(event, { ...payload, action: 'edited' })).toEqual({
        accept: false,
        code: 'event_not_issues',
        reason: `event "${event}" is not "issues"`,
        repository: 'paulo/app',
      })
    },
  )

  it.each(ROUTED.filter((r) => r.event !== 'issues'))(
    'refuses a $event payload that lacks what $intent.kind carries',
    ({ event, payload }) => {
      const decision = decideIngress(event, { action: payload.action, repository })
      expect(decision).toMatchObject({
        accept: false,
        code: 'payload_invalid',
        repository: 'paulo/app',
      })
      expect(decision).not.toHaveProperty('intent')
    },
  )

  it('refuses an issue closed, reopened or unlabeled by nobody', () => {
    for (const action of ['closed', 'reopened', 'unlabeled']) {
      const decision = decideIngress('issues', {
        action,
        label: { name: 'factory' },
        issue: issue(),
        repository,
      })
      expect(decision, action).toMatchObject({ accept: false, code: 'payload_invalid' })
      expect(decision, action).not.toHaveProperty('intent')
    }
  })

  it('ignores the removal of another label, or of no label at all', () => {
    for (const label of [{ name: 'bug' }, undefined]) {
      expect(
        decideIngress('issues', {
          action: 'unlabeled',
          label,
          issue: issue(),
          repository,
          sender: actor,
        }),
      ).toEqual({
        accept: false,
        code: 'action_not_relevant',
        reason: 'action "unlabeled" does not hand an issue to the factory',
        repository: 'paulo/app',
      })
    }
  })

  it('still ignores an action of an issue that means nothing to the factory', () => {
    expect(
      decideIngress('issues', { action: 'edited', issue: issue(['factory']), repository }),
    ).toMatchObject({ accept: false, code: 'action_not_relevant' })
  })

  it('ignores a label event that names no label, without failing', () => {
    expect(
      decideIngress('issues', { action: 'labeled', issue: issue(), repository }),
    ).toMatchObject({
      accept: false,
      code: 'label_not_factory',
      reason: 'label "" is not "factory"',
    })
  })

  it('ignores an issue opened with other labels, or with none listed', () => {
    const { number, title } = issue()
    for (const opened of [issue(['bug']), { number, title }]) {
      expect(
        decideIngress('issues', { action: 'opened', issue: opened, repository }),
      ).toMatchObject({
        accept: false,
        code: 'action_not_relevant',
      })
    }
  })

  it('does not route an event only because its name is a property every object has', () => {
    expect(decideIngress('constructor', { action: 'created', repository })).toMatchObject({
      accept: false,
      code: 'event_not_issues',
    })
  })

  it('lists the events the App must subscribe to', () => {
    expect(ROUTED_EVENTS).toEqual([
      'issues',
      'issue_comment',
      'pull_request_review',
      'pull_request_review_comment',
      'check_suite',
      'check_run',
      'pull_request',
    ])
  })
  it('names the events it reads that the App does not subscribe to, in its own order', () => {
    expect(missingRoutedEvents(['check_run', 'issues', 'push'])).toEqual([
      'issue_comment',
      'pull_request_review',
      'pull_request_review_comment',
      'check_suite',
      'pull_request',
    ])
    expect(missingRoutedEvents([...ROUTED_EVENTS])).toEqual([])
  })
})

type ToReview = Extract<RoutedIntent, { kind: 'pull_request_to_review' }>

const SHA = 'a'.repeat(40)

const payload = (over: Record<string, unknown> = {}, head: Record<string, unknown> = {}) => ({
  action: 'opened',
  number: 12,
  pull_request: {
    title: 'Add a retry',
    body: 'Fixes the flake',
    draft: false,
    user: { login: 'ana', type: 'User' },
    author_association: 'COLLABORATOR',
    head: { sha: SHA, ref: 'ana/retry', repo: { full_name: 'ana/app' }, ...head },
    base: { ref: 'main' },
    ...over,
  },
  repository: { full_name: 'paulo/app' },
})

const intentOf = (body: unknown): ToReview => {
  const decision = decideIngress('pull_request', body)
  if (
    decision.accept ||
    !('intent' in decision) ||
    decision.intent.kind !== 'pull_request_to_review'
  ) {
    throw new Error(`not routed: ${JSON.stringify(decision)}`)
  }
  return decision.intent
}

describe('a pull_request delivery', () => {
  it.each(['opened', 'synchronize', 'ready_for_review'])('is routed on %s', (action) => {
    const intent = intentOf({ ...payload(), action })
    expect(intent).toMatchObject({
      repository: 'paulo/app',
      pullNumber: 12,
      headSha: SHA,
      headRepository: 'ana/app',
      authorLogin: 'ana',
      authorAssociation: 'COLLABORATOR',
      baseRef: 'main',
    })
  })

  it('is ignored for any other action', () => {
    expect(decideIngress('pull_request', { ...payload(), action: 'closed' })).toMatchObject({
      accept: false,
      code: 'event_not_issues',
    })
  })

  it('is invalid without a head commit', () => {
    const bad = payload()
    delete (bad.pull_request.head as Record<string, unknown>).sha
    expect(decideIngress('pull_request', bad)).toMatchObject({ code: 'payload_invalid' })
  })

  it('names a deleted fork by an empty head repository', () => {
    expect(intentOf(payload({}, { repo: null })).headRepository).toBe('')
  })
})

describe('notReviewed', () => {
  const why = (over: Record<string, unknown> = {}, head: Record<string, unknown> = {}) =>
    notReviewed(intentOf(payload(over, head)))

  it('lets a collaborator, a member and an owner through, from a fork or not', () => {
    for (const author_association of ['OWNER', 'COLLABORATOR']) {
      expect(why({ author_association })).toBeUndefined()
    }
    expect(why({}, { repo: { full_name: 'paulo/app' } })).toBeUndefined()
  })

  it('refuses an author without write access', () => {
    for (const author_association of ['NONE', 'FIRST_TIME_CONTRIBUTOR', 'CONTRIBUTOR']) {
      expect(why({ author_association })).toContain('write access')
    }
  })

  it('refuses a draft, a bot and a deleted fork', () => {
    expect(why({ draft: true })).toContain('draft')
    expect(why({ user: { login: 'dependabot[bot]', type: 'Bot' } })).toContain('bot')
    expect(why({}, { repo: null })).toContain('gone')
  })

  it('refuses the pull request the factory opened, and only in the repository itself', () => {
    const ours = { ref: 'factory/467', repo: { full_name: 'paulo/app' } }
    expect(why({}, ours)).toContain('the factory opened it')
    expect(why({}, { ref: 'factory/467', repo: { full_name: 'ana/app' } })).toBeUndefined()
  })

  it('refuses a head that is not a commit', () => {
    expect(why({}, { sha: '--upload-pack=x' })).toContain('not a commit')
  })
})

describe('notReviewed: an organisation member is not someone with write access', () => {
  it('refuses MEMBER, which only says the author belongs to the owning organisation', () => {
    const intent = decideIngress('pull_request', {
      action: 'opened',
      number: 3,
      pull_request: {
        title: 't',
        user: { login: 'bob', type: 'User' },
        author_association: 'MEMBER',
        head: { sha: 'a'.repeat(40), ref: 'bob/x', repo: { full_name: 'bob/app' } },
        base: { ref: 'main' },
      },
      repository: { full_name: 'paulo/app' },
    })
    if (intent.accept || !('intent' in intent) || intent.intent.kind !== 'pull_request_to_review') {
      throw new Error('not routed')
    }
    expect(notReviewed(intent.intent)).toContain('write access')
  })
})

describe('notReviewed: an organisation member is not someone with write access', () => {
  it('refuses MEMBER, which only says the author belongs to the owning organisation', () => {
    const decision = decideIngress('pull_request', {
      action: 'opened',
      number: 3,
      pull_request: {
        title: 't',
        user: { login: 'bob', type: 'User' },
        author_association: 'MEMBER',
        head: { sha: 'a'.repeat(40), ref: 'bob/x', repo: { full_name: 'bob/app' } },
        base: { ref: 'main' },
      },
      repository: { full_name: 'paulo/app' },
    })
    if (decision.accept || !('intent' in decision)) throw new Error('not routed')
    expect(
      notReviewed(decision.intent as Extract<RoutedIntent, { kind: 'pull_request_to_review' }>),
    ).toContain('write access')
  })
})

it('accepts a second intake label and applies issue author filters to both labels', () => {
  const rules = { issue_labeled: { enabled: true, label: 'ready', associations: ['OWNER'] } }
  const delivery = {
    action: 'opened',
    repository,
    issue: { ...issue(['ready']), author_association: 'OWNER' },
  }
  expect(decideIngress('issues', delivery, rules).accept).toBe(true)
  expect(decideIngress('issues', { ...delivery, issue: issue(['factory']) }, rules).code).toBe(
    'trigger_filtered',
  )
  expect(
    decideIngress(
      'issues',
      { ...delivery, action: 'unlabeled', sender: { login: 'x' }, label: { name: 'ready' } },
      rules,
    ).code,
  ).toBe('issue_unlabeled')
})
it('filters written feedback by the comment author, independently of the issue author', () => {
  const payload = {
    action: 'created',
    repository,
    issue: issue(),
    comment: { id: 1, user: { login: 'u' }, body: 'answer', author_association: 'MEMBER' },
  }
  expect(
    decideIngress('issue_comment', payload, {
      issue_comment_created: { enabled: true, associations: ['OWNER'] },
    }).code,
  ).toBe('trigger_filtered')
  expect(decideIngress('issue_comment', payload, { answer: { enabled: false } }).code).toBe(
    'issue_comment_created',
  )
})
