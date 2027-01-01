import { describe, expect, it } from 'vitest'
import type { GithubApi, OpenedPullRequest } from '../github/pulls'
import { GuardBlocked } from '../trust/guard'
import { openPullRequestReducing } from './pull-request-open'
import { minimalPullRequestBody, pullRequestBody, type PullRequestBodyInput } from './run-support'

const MARKER = '1799000000003'

const input: PullRequestBodyInput = {
  issueNumber: 7,
  sha: 'abc1234def',
  rows: [{ name: 'test', command: 'pnpm test', passed: true, durationMs: 1_000, output: '' }],
  agentSummary: 'Changed the run.',
  review: {
    reviewer: 'codex',
    attempt: 1,
    outcome: { verdict: 'approve', summary: 'Fine.', findings: [] },
  },
  plan: `- why: the journal entry dated ${MARKER}`,
  taskId: 3339,
}

/** A GitHub that runs every text through `guard` before it "opens" the pull request, as `createGithubApi` does. */
function fakeApi(guard: (text: string) => void) {
  const opened: { title: string; body: string }[] = []
  const api: Pick<GithubApi, 'openPullRequest'> = {
    async openPullRequest(_repo, _token, pull) {
      guard(pull.title)
      guard(pull.body)
      opened.push({ title: pull.title, body: pull.body })
      return { number: 12, url: 'https://github.com/o/r/pull/12' } as OpenedPullRequest
    },
  }
  return { api, opened }
}

const refusing = (test: (text: string) => boolean) => (text: string) => {
  if (test(text)) throw new GuardBlocked('pii_exposure', 'a phone number')
}

const open = (api: Pick<GithubApi, 'openPullRequest'>, title = 'Add truncate (#7)') =>
  openPullRequestReducing(
    api,
    'o/r',
    'token',
    { head: 'factory/7', base: 'develop', title, body: pullRequestBody(input) },
    minimalPullRequestBody(input),
  )

describe('openPullRequestReducing (#2029)', () => {
  it('opens with the minimal body when the guard refuses the full one, and names the policy', async () => {
    const { api, opened } = fakeApi(refusing((text) => text.includes(MARKER)))
    const result = await open(api)
    expect(result.pull.number).toBe(12)
    expect(result.reduced).toEqual({ policy: 'pii_exposure', reason: 'a phone number' })
    expect(opened).toHaveLength(1)
    expect(opened[0]?.body).not.toContain(MARKER)
    expect(opened[0]?.body).toContain('`pnpm test`')
  })

  it('opens with the full body, reducing nothing, when the guard allows it', async () => {
    const { api, opened } = fakeApi(() => {})
    const result = await open(api)
    expect(result.reduced).toBeUndefined()
    expect(opened[0]?.body).toContain(MARKER)
  })

  it('fails when the guard refuses every text', async () => {
    const { api, opened } = fakeApi(refusing(() => true))
    await expect(open(api)).rejects.toBeInstanceOf(GuardBlocked)
    expect(opened).toHaveLength(0)
  })

  it('a refused title still fails: it is never reduced', async () => {
    const { api, opened } = fakeApi(refusing((text) => text.includes('forbidden')))
    await expect(open(api, 'forbidden title')).rejects.toBeInstanceOf(GuardBlocked)
    expect(opened).toHaveLength(0)
  })

  it('fails as before when there is no minimal body (a task from before it was kept)', async () => {
    const { api } = fakeApi(refusing((text) => text.includes(MARKER)))
    await expect(
      openPullRequestReducing(
        api,
        'o/r',
        'token',
        { head: 'factory/7', title: 't', body: pullRequestBody(input) },
        undefined,
      ),
    ).rejects.toBeInstanceOf(GuardBlocked)
  })

  it('lets any other error through without a second attempt', async () => {
    let calls = 0
    const api: Pick<GithubApi, 'openPullRequest'> = {
      async openPullRequest() {
        calls++
        throw new Error('GitHub answered 500')
      },
    }
    await expect(open(api)).rejects.toThrow('GitHub answered 500')
    expect(calls).toBe(1)
  })
})
