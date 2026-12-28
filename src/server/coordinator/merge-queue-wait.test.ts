import { describe, expect, it } from 'vitest'

import type { Database } from '../db'
import type { GithubApp } from '../github/app'
import { FakeGithub } from '../../test/fake-github'

import type { Decision, RecordedAction } from './decide'
import type { TaskException } from './exceptions'
import { mergeQueueWait, queuedDecision, type MergeQueueWaitDeps } from './merge-queue-wait'

const URL = 'https://github.com/o/r/pull/12'
const exception = {
  taskId: 7,
  kind: 'checks_red',
  head: 'abc1234@3',
  evidence: 'CI failed',
} as TaskException
const sendBack: Decision = { action: 'send_back', reason: 'checks failed', note: 'fix CI' }

/** A database whose only read is the task's repository and pull request. */
const dbWith = (rows: { repository: string; pullRequestUrl: string | null }[]) =>
  ({
    select: () => ({ from: () => ({ where: async () => rows }) }),
  }) as unknown as Database

function setup(rows = [{ repository: 'o/r', pullRequestUrl: URL as string | null }]) {
  const api = new FakeGithub()
  const deps: MergeQueueWaitDeps = {
    db: dbWith(rows),
    github: {
      installationToken: async () => ({ token: 't', expiresAt: new Date() }),
    } as unknown as GithubApp,
    api,
  }
  return { api, deps }
}

describe('mergeQueueWait (#1625)', () => {
  it("turns the coordinator's send-back for a queued pull request into a wait, with the reason", async () => {
    const { api, deps } = setup()
    api.repo('o/r').mergeQueued.add(12)

    const decision = await mergeQueueWait(deps, exception, sendBack, [])

    expect(decision.action).toBe('wait')
    expect(decision.quiet).toBeUndefined()
    expect(decision.reason).toContain("the send_back would push to the task's branch")
    expect(decision.reason).toContain(`${URL} is in the merge queue`)
  })

  it('keeps the send-back once the pull request is out of the queue', async () => {
    const { api, deps } = setup()

    expect(await mergeQueueWait(deps, exception, sendBack, [])).toBe(sendBack)
    expect(api.callsTo('pullRequestInMergeQueue')).toEqual([[12]])
  })

  it.each(['merge_base', 'review_again', 'retry_from_finding', 'scope', 'redesign'] as const)(
    'waits for a %s of a queued pull request too',
    async (action) => {
      const { api, deps } = setup()
      api.repo('o/r').mergeQueued.add(12)
      const decided = await mergeQueueWait(deps, exception, { action, reason: 'r' }, [])
      expect(decided.action).toBe('wait')
    },
  )

  it('asks nothing for an action that pushes nothing', async () => {
    const { api, deps } = setup()
    api.repo('o/r').mergeQueued.add(12)
    const escalate: Decision = { action: 'escalate', reason: 'a person' }

    expect(await mergeQueueWait(deps, exception, escalate, [])).toBe(escalate)
    expect(api.callsTo('pullRequestInMergeQueue')).toEqual([])
  })

  it('asks nothing for a task with no pull request', async () => {
    const { api, deps } = setup([{ repository: 'o/r', pullRequestUrl: null }])

    expect(await mergeQueueWait(deps, exception, sendBack, [])).toBe(sendBack)
    expect(api.callsTo('pullRequestInMergeQueue')).toEqual([])
  })

  it('waits, naming why, when GitHub does not say whether it is queued', async () => {
    const { api, deps } = setup()
    api.fail('pullRequestInMergeQueue', new Error('GitHub answered 502'))

    const decision = await mergeQueueWait(deps, exception, sendBack, [])

    expect(decision.action).toBe('wait')
    expect(decision.reason).toContain('could not be read (GitHub answered 502)')
  })
})

describe('queuedDecision', () => {
  const held = `${URL} is in the merge queue`

  it('makes a second wait on the same exception and head quiet, so it is recorded once', () => {
    const before: RecordedAction[] = [
      { exceptionKind: 'checks_red', headSha: 'abc1234@3', action: 'wait', outcome: 'deferred' },
    ]
    expect(queuedDecision(exception, sendBack, held, before)).toMatchObject({
      action: 'wait',
      quiet: true,
    })
  })

  it('leaves the decision alone when nothing holds the pull request', () => {
    expect(queuedDecision(exception, sendBack, undefined, [])).toBe(sendBack)
  })
})
