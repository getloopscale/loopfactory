import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../db'
import { FakeGithub } from '../../test/fake-github'

import { integrate, openForMerge, taskMerge, type ApprovedWork } from './integration'

vi.mock('./promotion-merge', async (original) => ({
  ...(await original<object>()),
  integrationHeldUntil: async () => undefined,
}))

const OWN = 'getloopscale/loopfactory'
const SHA = 'abc1234'
let api: FakeGithub

/** What the integration did with the database, in order, alongside the calls to GitHub. */
let steps: string[]

/** A database that records the task row lock, the writes and the end of the transaction they are in. */
const recordingDb = () => {
  const query = {
    update: () => ({
      set: (values: object) => ({
        where: async () => {
          steps.push(`update ${Object.keys(values).join(',')}`)
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          for: async (mode: string) => {
            steps.push(`lock ${mode}`)
            return [{ id: 1 }]
          },
        }),
      }),
    }),
  }
  return {
    ...query,
    transaction: async <T>(body: (tx: typeof query) => Promise<T>) => {
      steps.push('begin')
      const result = await body(query)
      steps.push('commit')
      return result
    },
  } as unknown as Database
}

const work = (repository: string): ApprovedWork => ({
  db: recordingDb(),
  api,
  taskId: 1,
  repository,
  token: 't',
  branch: 'factory/95',
  integration: 'workspace',
  title: 'Fix (#95)',
})

const open = (repository: string) => {
  api.repo(repository).prepare()
  return api.repo(repository).pullRequest({
    number: 5,
    headRef: 'factory/95',
    baseRef: 'workspace',
    headSha: SHA,
    mergeableState: 'blocked',
  })
}

beforeEach(() => {
  api = new FakeGithub()
  steps = []
})

describe('integrate on the factory repository', () => {
  it('merges nothing and enables no auto-merge when the CI check is not required', async () => {
    const pr = open(OWN)

    const result = await integrate(work(OWN), SHA, pr)

    expect(result).toMatchObject({ error: expect.stringContaining('`check`') })
    expect(api.callsTo('mergePullRequest')).toEqual([])
    expect(api.callsTo('enableAutoMerge')).toEqual([])
  })

  it('refuses when only an unrelated CI status is required', async () => {
    const pr = open(OWN)
    api.repo(OWN).required.set('workspace', ['CI'])

    expect(await integrate(work(OWN), SHA, pr)).toHaveProperty('error')
    expect(api.callsTo('mergePullRequest')).toEqual([])
  })

  it('waits for the check once it is required', async () => {
    const pr = open(OWN)
    api.repo(OWN).required.set('workspace', ['check'])

    expect(await integrate(work(OWN), SHA, pr)).toEqual({ awaitingChecks: ['check'] })
    expect(api.callsTo('mergePullRequest')).toEqual([])
  })
})

describe('integrate on another repository', () => {
  it('merges with no required checks, as before', async () => {
    const pr = open('paulo/app')

    await integrate(work('paulo/app'), SHA, pr)

    expect(api.callsTo('mergePullRequest')).toHaveLength(1)
  })

  it('merges and writes mergedSha under the lock of the task row, so a relabel waits for it (#1044)', async () => {
    const pr = open('paulo/app')
    api.before('mergePullRequest', () => {
      steps.push('merge')
    })

    await integrate(work('paulo/app'), SHA, pr)

    expect(steps).toEqual(['begin', 'lock update', 'merge', 'update mergedSha', 'commit'])
  })

  it('writes nothing and keeps no lock when GitHub refuses the merge', async () => {
    const pr = open('paulo/app')
    api.fail(
      'mergePullRequest',
      new Error('GitHub answered 405 merging: Pull Request is not mergeable'),
    )

    expect(await integrate(work('paulo/app'), SHA, pr)).toEqual({
      error: 'GitHub answered 405 merging: Pull Request is not mergeable',
    })
    expect(steps).toEqual(['begin', 'lock update', 'commit'])
  })
})

describe('integrate a pull request that is not the expected one', () => {
  const REPO = 'paulo/app'
  const untouched = () => {
    expect(api.callsTo('markReadyForReview')).toEqual([])
    expect(api.callsTo('enableAutoMerge')).toEqual([])
    expect(api.callsTo('mergePullRequest')).toEqual([])
  }

  it('refuses one into another base, and touches nothing', async () => {
    const pr = { ...open(REPO), baseRef: 'main', draft: true, title: '[needs a person] Fix' }

    expect(await integrate(work(REPO), SHA, pr)).toEqual({
      error: 'pull request #5 goes into main, not into workspace',
    })
    untouched()
  })

  it('refuses one from a fork, or from a fork that was deleted', async () => {
    const pr = open(REPO)

    expect(await integrate(work(REPO), SHA, { ...pr, headRepo: 'stranger/app' })).toEqual({
      error: 'pull request #5 comes from stranger/app, not from paulo/app',
    })
    expect(await integrate(work(REPO), SHA, { ...pr, headRepo: undefined })).toEqual({
      error: 'pull request #5 comes from a repository that no longer exists, not from paulo/app',
    })
    untouched()
  })

  it('merges the one into the integration branch when the same head has another into another base', async () => {
    api.repo(REPO).prepare()
    api.repo(REPO).pullRequest({ number: 4, headRef: 'factory/95', baseRef: 'develop' })
    api.repo(REPO).pullRequest({ number: 5, headRef: 'factory/95', baseRef: 'workspace' })
    api.repo(REPO).heads.set('factory/95', SHA)

    const opened = await api.openPullRequest(REPO, 't', {
      head: 'factory/95',
      base: 'workspace',
      title: 'Fix (#95)',
      body: '',
    })
    await integrate(work(REPO), SHA, opened)

    expect(opened.number).toBe(5)
    expect(api.callsTo('mergePullRequest').map(([number]) => number)).toEqual([5])
    expect(api.repo(REPO).pull(4)?.merged).toBe(false)
  })
})

describe("open for the repository's own merge (#1550)", () => {
  const REPO = 'getloopscale/loop-runtime'
  /** Every call that merges, promotes or tags: none is made for a repository that keeps the merge. */
  const nothingMerged = () => {
    expect(api.callsTo('mergePullRequest')).toEqual([])
    expect(api.callsTo('enableAutoMerge')).toEqual([])
    expect(api.callsTo('disableAutoMerge')).toEqual([])
    expect(api.callsTo('createRelease')).toEqual([])
    expect(api.callsTo('createBranch')).toEqual([])
    expect(api.callsTo('deleteBranch')).toEqual([])
    expect(api.callsTo('requiredChecks')).toEqual([])
  }

  it('marks a draft ready, with its title restored, and calls no merge, auto-merge, promotion or tag', async () => {
    api.repo(REPO).required.set('workspace', ['CI gate'])
    const pr = { ...open(REPO), draft: true, title: '[needs a person] Fix (#95)' }

    expect(await openForMerge(work(REPO), pr)).toEqual({ ready: true })

    expect(api.callsTo('markReadyForReview')).toEqual([[5, 'Fix (#95)']])
    nothingMerged()
  })

  it('leaves a pull request that is already ready as it is', async () => {
    expect(await openForMerge(work(REPO), open(REPO))).toEqual({ ready: true })

    expect(api.callsTo('markReadyForReview')).toEqual([])
    nothingMerged()
  })

  it('refuses a pull request into another base, and touches nothing', async () => {
    const pr = { ...open(REPO), baseRef: 'main', draft: true }

    expect(await openForMerge(work(REPO), pr)).toEqual({
      error: 'pull request #5 goes into main, not into workspace',
    })
    expect(api.callsTo('markReadyForReview')).toEqual([])
    nothingMerged()
  })
})

describe('integrate into a branch that merges through a merge queue (#1552)', () => {
  it.each([[[]], [['CI gate']]])(
    'refuses with the reason and neither turns on auto-merge nor merges (required: %j)',
    async (required) => {
      const pr = open('paulo/app')
      api.repo('paulo/app').mergeQueues.set('workspace', 'REBASE')
      api.repo('paulo/app').required.set('workspace', required)

      const result = await integrate(work('paulo/app'), SHA, pr)

      expect(result).toEqual({
        error: expect.stringContaining(
          'workspace of paulo/app merges through a merge queue (rebase)',
        ),
      })
      expect(api.callsTo('enableAutoMerge')).toEqual([])
      expect(api.callsTo('mergePullRequest')).toEqual([])
      expect(api.repo('paulo/app').pull(5)?.state).toBe('open')
      expect(steps).toEqual([])
    },
  )
})

describe('taskMerge (#1611)', () => {
  it('rebases the pull request of a repository that keeps the merge, never squashes it', () => {
    expect(taskMerge('pull_request', 'Fix the parser (#4)')).toEqual({ method: 'rebase' })
  })

  it('squashes with the named title anywhere else', () => {
    expect(taskMerge(undefined, 'Fix the parser (#4)')).toEqual({
      method: 'squash',
      title: 'Fix the parser (#4)',
    })
  })
})
