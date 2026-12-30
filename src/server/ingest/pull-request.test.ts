import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../db'

import type { RoutedIntent } from './decide'
import { ActionRefused, AutoMergeNotStopped } from '../panel/actions'
import { raiseFinding } from '../factory/findings'

import { actOnWriting, type Reactions } from './pull-request'

vi.mock('../factory/findings', () => ({ raiseFinding: vi.fn(async () => 'opened') }))

/** A transaction that answers the task lookup with `row` and nothing else. */
const database = (row: Record<string, unknown> | undefined, enabled = true) =>
  ({
    select: () => ({
      from: () => ({
        where: () => ({
          for: async () => (row ? [row] : []),
          // The repository lookup is awaited without a lock.
          then: (resolve: (rows: unknown[]) => void) => resolve(enabled ? [{ id: 1 }] : []),
        }),
      }),
    }),
  }) as unknown as Database

const review = (over: Record<string, unknown> = {}): RoutedIntent =>
  ({
    kind: 'pull_request_review_submitted',
    repository: 'paulo/app',
    pullRequestNumber: 12,
    reviewId: 77,
    reviewState: 'commented',
    headSha: 'abc',
    actorLogin: 'alice',
    actorAssociation: 'OWNER',
    actorIsBot: false,
    text: 'misses the empty-input case',
    ...over,
  }) as RoutedIntent

const open = { id: 5, repository: 'paulo/app', issueNumber: 3, stage: 'done', mergedSha: null }

const reactions = (over: Partial<Reactions> = {}): Reactions => ({
  sendBack: vi.fn(async () => undefined),
  followUp: vi.fn(async () => undefined),
  ...over,
})

describe('what is written on a pull request', () => {
  it('sends the work back for a trusted author on an open pull request', async () => {
    const sendBack = vi.fn(async () => undefined)
    const result = await actOnWriting(database(open), review(), reactions({ sendBack }))
    expect(result).toEqual({ done: 'sent_back', taskId: 5 })
    expect(sendBack).toHaveBeenCalledWith(5, expect.stringContaining('misses the empty-input case'))
  })

  it.each([
    ['an author the repository does not trust', { actorAssociation: 'NONE' }],
    ['a bot', { actorIsBot: true }],
    ['a review with no text', { text: '' }],
  ])('starts nothing for %s', async (_, over) => {
    const sendBack = vi.fn()
    const result = await actOnWriting(database(open), review(over), reactions({ sendBack }))
    expect(result?.done).toBe('ignored')
    expect(sendBack).not.toHaveBeenCalled()
  })

  it('starts nothing for an approval with text, on open and on merged work', async () => {
    const sendBack = vi.fn()
    const followUp = vi.fn()
    for (const mergedSha of [null, 'm']) {
      const result = await actOnWriting(
        database({ ...open, mergedSha }),
        review({ reviewState: 'approved', text: 'LGTM, thanks' }),
        reactions({ sendBack, followUp }),
      )
      expect(result?.done).toBe('ignored')
    }
    expect(sendBack).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
  })

  it('still acts on a review that requests changes', async () => {
    const sendBack = vi.fn(async () => undefined)
    const result = await actOnWriting(
      database(open),
      review({ reviewState: 'changes_requested' }),
      reactions({ sendBack }),
    )
    expect(result?.done).toBe('sent_back')
  })

  it('starts nothing and files nothing in a repository the owner disabled', async () => {
    const sendBack = vi.fn()
    const followUp = vi.fn()
    for (const mergedSha of [null, 'm']) {
      const result = await actOnWriting(
        database({ ...open, mergedSha }, false),
        review(),
        reactions({ sendBack, followUp }),
      )
      expect(result?.done).toBe('ignored')
    }
    expect(sendBack).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
  })

  it('files a follow-up, named by the review, when the work is already merged', async () => {
    const sendBack = vi.fn()
    const followUp = vi.fn(async () => undefined)
    const result = await actOnWriting(
      database({ ...open, mergedSha: 'm' }),
      review(),
      reactions({ sendBack, followUp }),
    )
    expect(result).toEqual({ done: 'follow_up', taskId: 5 })
    expect(followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        signature: 'written:paulo/app:pull_request_review_submitted:77',
        issueNumber: 3,
      }),
    )
    expect(sendBack).not.toHaveBeenCalled()
  })

  it('sends nothing back on a pull request a person already merged, before the factory adopts the merge', async () => {
    const sendBack = vi.fn()
    const followUp = vi.fn()
    const result = await actOnWriting(
      database({ ...open, stage: 'handoff' }),
      review({ pullRequestMerged: true }),
      reactions({ sendBack, followUp }),
    )
    expect(result).toEqual({
      done: 'ignored',
      taskId: 5,
      reason: expect.stringContaining('already merged'),
    })
    expect(sendBack).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
  })

  it('lets a failed follow-up through, so the delivery rolls back and is delivered again', async () => {
    const followUp = vi.fn(async () => {
      throw new Error('GitHub is down')
    })
    await expect(
      actOnWriting(database({ ...open, mergedSha: 'm' }), review(), reactions({ followUp })),
    ).rejects.toThrow('GitHub is down')
  })

  it('ignores, with its reason, a send-back the panel refuses', async () => {
    const sendBack = vi.fn(async () => {
      throw new ActionRefused('this task cannot be sent back now')
    })
    expect(await actOnWriting(database(open), review(), reactions({ sendBack }))).toEqual({
      done: 'ignored',
      taskId: 5,
      reason: 'this task cannot be sent back now',
    })
  })

  it('does not hide another failure of a send-back', async () => {
    const sendBack = vi.fn(async () => {
      throw new Error('database down')
    })
    await expect(actOnWriting(database(open), review(), reactions({ sendBack }))).rejects.toThrow(
      'database down',
    )
  })

  it.each([
    ['answers 502', 'GitHub answered 502 changing paulo/app#12'],
    ['refuses for its rate limit', 'GitHub rate limit spent: a call was refused with 403'],
  ])(
    'keeps the delivery and opens a finding when GitHub %s to the auto-merge call (#1083)',
    async (_, reason) => {
      vi.mocked(raiseFinding).mockClear()
      const url = 'https://github.com/paulo/app/pull/12'
      const sendBack = vi.fn(async () => {
        throw new AutoMergeNotStopped(url, reason)
      })
      const tx = database(open)

      const result = await actOnWriting(tx, review(), reactions({ sendBack }))

      expect(result).toEqual({
        done: 'reported',
        taskId: 5,
        reason: `GitHub did not turn auto-merge off on ${url}: ${reason}`,
      })
      expect(raiseFinding).toHaveBeenCalledOnce()
      const [db, found] = vi.mocked(raiseFinding).mock.calls[0]
      expect(db).toBe(tx)
      expect(found).toMatchObject({
        key: 'orphaned:review_send_back:5',
        kind: 'orphaned',
        subject: 'review_send_back',
        taskId: 5,
        ref: url,
      })
      expect(found.detail).toContain('alice asked for changes')
      expect(found.detail).toContain(reason)
      expect(found.detail).toContain('Send the task back from its page')
      expect(found.detail).toContain('misses the empty-input case')
    },
  )

  it('quotes at most the start of a long review in the finding', async () => {
    vi.mocked(raiseFinding).mockClear()
    const sendBack = vi.fn(async () => {
      throw new AutoMergeNotStopped('u', 'GitHub answered 502')
    })
    await actOnWriting(database(open), review({ text: 'x'.repeat(5000) }), reactions({ sendBack }))
    const [, found] = vi.mocked(raiseFinding).mock.calls[0]
    expect(found.detail).toContain(`${'x'.repeat(1000)}…`)
    expect(found.detail).not.toContain('x'.repeat(1001))
  })

  it('opens no finding for a send-back that succeeds or that the panel refuses', async () => {
    vi.mocked(raiseFinding).mockClear()
    await actOnWriting(database(open), review(), reactions())
    await actOnWriting(
      database(open),
      review(),
      reactions({
        sendBack: async () => {
          throw new ActionRefused('this work is already integrated')
        },
      }),
    )
    expect(raiseFinding).not.toHaveBeenCalled()
  })

  it('ignores a task that no run left a pull request for, and a pull request no task has', async () => {
    const sendBack = vi.fn()
    const r = reactions({ sendBack })
    expect((await actOnWriting(database({ ...open, stage: 'intake' }), review(), r))?.done).toBe(
      'ignored',
    )
    expect((await actOnWriting(database(undefined), review(), r))?.done).toBe('ignored')
    expect(sendBack).not.toHaveBeenCalled()
  })

  it('leaves other intents alone', async () => {
    const intent = {
      kind: 'issue_closed',
      repository: 'paulo/app',
      issueNumber: 3,
      actorLogin: 'a',
    }
    expect(await actOnWriting(database(open), intent as RoutedIntent, reactions())).toBeUndefined()
  })
})
