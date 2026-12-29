import { describe, expect, it } from 'vitest'

import {
  deliveredAsPullRequest,
  handoffMergeFinding,
  heldByBaseDone,
  mergedByPerson,
  pendingCompletionOf,
  workBranchToDelete,
} from './await-ci'

describe('the pending completion of an integration (#803)', () => {
  it('reads what a claimed integration still has to do', () => {
    expect(
      pendingCompletionOf({
        integratedBy: 'person',
        mergedSha: 'm',
        pendingCompletion: { attempts: 3, agentSummary: 'did it', advanced: { developSha: 'd' } },
      }),
    ).toEqual({
      integratedBy: 'person',
      attempts: 3,
      agentSummary: 'did it',
      advanced: { developSha: 'd' },
    })
  })

  it("takes an unnamed merge for GitHub's auto-merge, and fills what the run did not record", () => {
    expect(pendingCompletionOf({ pendingCompletion: {} })).toEqual({
      integratedBy: 'auto-merge',
      attempts: 1,
      agentSummary: '',
    })
  })

  it('finds nothing pending on a completed event, or on none', () => {
    expect(pendingCompletionOf({ mergedSha: 'm', preRelease: 'pre/7-m' })).toBeNull()
    expect(pendingCompletionOf({ pendingCompletion: null })).toBeNull()
    expect(pendingCompletionOf(null)).toBeNull()
  })
})

describe('who merged a handed-over pull request (#1073)', () => {
  const app = { login: 'loopscalefactory[bot]', id: 4242, type: 'Bot' }
  const owner = { login: 'paulo', id: 1001, type: 'User' }

  it("is a person's merge only for a user GitHub names that is not the factory's App", () => {
    expect(mergedByPerson(owner, 4242)).toBe(true)
    expect(mergedByPerson(owner, undefined)).toBe(true)
    expect(mergedByPerson(app, 4242)).toBe(false)
    // The App unknown, a bot is still no person; nor is an unnamed merger.
    expect(mergedByPerson(app, undefined)).toBe(false)
    expect(mergedByPerson(undefined, 4242)).toBe(false)
  })

  it('tells the App by its user id, never by its login', () => {
    expect(mergedByPerson({ login: 'paulo', id: 4242, type: 'User' }, 4242)).toBe(false)
    expect(mergedByPerson({ login: 'loopscalefactory[bot]', id: 7, type: 'User' }, 4242)).toBe(true)
  })

  it('is a finding on the task, linked to the pull request, that says who merged it', () => {
    const url = 'https://github.com/paulo/app/pull/12'
    expect(handoffMergeFinding(5, url, app, 4242)).toMatchObject({
      key: 'stalled:handoff_merge:5',
      kind: 'stalled',
      subject: 'handoff_merge',
      taskId: 5,
      ref: url,
      detail: expect.stringContaining("the factory's own App (loopscalefactory[bot]) merged it"),
    })
    expect(handoffMergeFinding(5, url, app, undefined).detail).toContain(
      'loopscalefactory[bot] (Bot, id 4242) merged it',
    )
    expect(handoffMergeFinding(5, url, undefined, 4242).detail).toContain(
      'GitHub did not say who merged it',
    )
  })

  it('names the action that exists: revert on GitHub, or accept the merge here (#1081)', () => {
    const { detail } = handoffMergeFinding(5, 'https://github.com/paulo/app/pull/12', app, 4242)
    expect(detail).toContain('revert it there, or accept the merge with "Accept the merge"')
    expect(detail).not.toContain('integrate it.')
  })
})

describe('what a waiting task was delivered as (#1550)', () => {
  it('is a pull request only when its done event says so', () => {
    expect(deliveredAsPullRequest({ delivery: 'pull_request', sha: 's' })).toBe(true)
    expect(deliveredAsPullRequest({ delivery: 'integrate' })).toBe(false)
    expect(deliveredAsPullRequest({ awaitingChecks: ['CI'] })).toBe(false)
    expect(deliveredAsPullRequest(null)).toBe(false)
    expect(deliveredAsPullRequest(undefined)).toBe(false)
  })
})

describe('the work branch deleted after a person merges its pull request (#1573)', () => {
  it('is the issue’s factory branch', () => {
    expect(workBranchToDelete(7, ['develop', 'main'])).toBe('factory/7')
    expect(workBranchToDelete(7, ['develop', undefined])).toBe('factory/7')
  })

  it('is never a branch the repository keeps, its integration or release branch', () => {
    expect(workBranchToDelete(7, ['factory/7', 'main'])).toBeUndefined()
    expect(workBranchToDelete(7, ['develop', 'Factory/7'])).toBeUndefined()
  })
})

describe('the done event of work the integration branch already held (#1804)', () => {
  const input = {
    sha: 'w'.repeat(40),
    mergedSha: 'b'.repeat(40),
    pullRequestUrl: 'https://github.com/paulo/app/pull/12',
    attempts: 2,
    agentSummary: 'the work',
  }

  it("is a person's merge whose completion is pending, which integrate-after-ci finishes", () => {
    const detail = heldByBaseDone({ ...input, pullRequestOnly: false })
    expect(detail).toMatchObject({
      heldByBase: true,
      integratedBy: 'person',
      mergedSha: input.mergedSha,
    })
    expect(pendingCompletionOf(detail)).toEqual({
      integratedBy: 'person',
      attempts: 2,
      agentSummary: 'the work',
    })
    expect(deliveredAsPullRequest(detail)).toBe(false)
  })

  it('is a merge of its pull request, with nothing pending, in a repository that keeps the merge', () => {
    const detail = heldByBaseDone({ ...input, pullRequestOnly: true })
    expect(detail).toMatchObject({ heldByBase: true, integratedBy: 'pull_request' })
    expect(pendingCompletionOf(detail)).toBeNull()
    expect(deliveredAsPullRequest(detail)).toBe(true)
  })
})
