import { beforeEach, describe, expect, it } from 'vitest'

import type { GithubApp } from '../github/app'
import type { Observation } from '../metrics/history'
import { FakeGithub } from '../../test/fake-github'

import {
  CONFIG_REGRESSION_LABEL,
  configWatchLog,
  settleWatches,
  type ConfigWatchGithub,
  type ConfigWatchStore,
  type OpenConfigurationWatch,
} from './config-watch'

const REPO = 'getloopscale/loopfactory'
const MERGE = 'abcdef0123456789'
const INTEGRATED = new Date('2026-12-10T12:00:00Z')
const AFTER = new Date('2026-12-14T06:00:00Z')

let api = new FakeGithub()
let labels: { issueNumber: number; labels: string[] }[] = []
let deps: ConfigWatchGithub

const github: GithubApp = { installationToken: async () => ({ token: 't', expiresAt: new Date() }) }

beforeEach(() => {
  api = new FakeGithub()
  // The integration of the held configuration: pull request 12 merged into the integration branch.
  api.repo(REPO).pullRequest({
    number: 12,
    headRef: 'factory/7',
    baseRef: 'workspace',
    state: 'closed',
    merged: true,
    mergeCommitSha: MERGE,
  })
  labels = []
  deps = {
    github,
    api,
    issues: {
      ensureLabel: async () => {},
      addLabels: async (_repo, _token, issueNumber, added) => {
        labels.push({ issueNumber, labels: added })
      },
    },
  }
})

/** The watch of that integration, still open, and a store that keeps its status in memory. */
const watched: OpenConfigurationWatch = {
  id: 1,
  repository: REPO,
  issueNumber: 7,
  issueTitle: 'Tighten the builder prompt',
  sha: MERGE,
  pullRequestNumber: 12,
  integratedAt: INTEGRATED,
}
function memoryStore() {
  const status = new Map<number, string>([[1, 'watching']])
  const store: ConfigWatchStore = {
    async claim(id) {
      if (status.get(id) !== 'watching') return false
      status.set(id, 'reverting')
      return true
    },
    async finish(id, from, fields) {
      if (status.get(id) !== from) return false
      status.set(id, fields.status)
      return true
    },
  }
  return { store, status }
}

/** Deliveries of `date` whose first verification passed (1) or not (0). */
const day = (date: string, values: number[]): Observation[] =>
  values.map((value, i) => ({
    metric: 'first_pass_checks',
    repository: 'paulo/app',
    at: new Date(`${date}T0${i + 1}:00:00Z`),
    value,
  }))
const before = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'].flatMap((d, i) =>
  day(`2026-12-${d}`, i % 2 === 0 ? [1, 1, 0] : [1, 1, 1]),
)
const after = (values: number[]) => ['11', '12', '13'].flatMap((d) => day(`2026-12-${d}`, values))

const reverts = () =>
  api.answered('revertPullRequest').map(([number, revert]) => ({ number, ...revert }))

describe('settleWatches', () => {
  it('opens one revert for the merge commit when first_pass_checks leaves its band', async () => {
    const { store, status } = memoryStore()
    const result = await settleWatches(
      deps,
      store,
      [watched],
      [...before, ...after([0, 0, 1])],
      AFTER,
    )

    expect(reverts()).toHaveLength(1)
    const [made] = reverts()
    expect(made.number).toBe(12)
    expect(made.title).toContain('first_pass_checks')
    expect(made.body).toContain('`first_pass_checks`')
    expect(made.body).toContain(MERGE.slice(0, 7))
    expect(made.body).toContain('9 deliveries on 3 days')
    expect(result.reverted).toEqual([1])
    expect(status.get(1)).toBe('reverted')
    // The issue is labelled and told the indicator, its band and the revert.
    expect(labels).toEqual([{ issueNumber: 7, labels: [CONFIG_REGRESSION_LABEL.name] }])
    const comments = api.answered('commentOnIssue')
    expect(comments).toHaveLength(1)
    expect(comments[0][0]).toBe(7)
    expect(comments[0][1]).toContain('first_pass_checks')
    expect(comments[0][1]).toContain('outside its band')
    expect(api.callsTo('mergePullRequest')).toHaveLength(0)
    expect(configWatchLog(result)).toContain('configuration_watch')
  })

  it('opens nothing while the indicator stays inside its band', async () => {
    const { store, status } = memoryStore()
    const result = await settleWatches(
      deps,
      store,
      [watched],
      [...before, ...after([1, 1, 0])],
      AFTER,
    )

    expect(reverts()).toHaveLength(0)
    expect(labels).toHaveLength(0)
    expect(api.answered('commentOnIssue')).toHaveLength(0)
    expect(result.waiting).toBe(1)
    expect(status.get(1)).toBe('watching')
    expect(configWatchLog(result)).toBeNull()
  })

  it('ends the watch clear once it is over with no regression, and opens nothing', async () => {
    const { store, status } = memoryStore()
    const result = await settleWatches(
      deps,
      store,
      [watched],
      [...before, ...after([1, 1, 0])],
      new Date('2026-12-25T00:00:00Z'),
    )
    expect(result.clear).toEqual([1])
    expect(status.get(1)).toBe('clear')
    expect(reverts()).toHaveLength(0)
  })

  it('a second regression signal on the same integration opens no second revert', async () => {
    const { store } = memoryStore()
    const observations = [...before, ...after([0, 0, 1])]
    await settleWatches(deps, store, [watched], observations, AFTER)
    const again = await settleWatches(
      deps,
      store,
      [watched],
      [...observations, ...day('2026-12-14', [0, 0, 0])],
      new Date('2026-12-15T06:00:00Z'),
    )

    expect(reverts()).toHaveLength(1)
    expect(again.reverted).toEqual([])
    expect(labels).toHaveLength(1)
    expect(api.answered('commentOnIssue')).toHaveLength(1)
    expect(api.callsTo('mergePullRequest')).toHaveLength(0)
  })

  it('a revert GitHub refuses is written down, still labels and comments, and is not tried again', async () => {
    const { store, status } = memoryStore()
    const refused = { ...watched, pullRequestNumber: 99 }
    const observations = [...before, ...after([0, 0, 1])]
    await settleWatches(deps, store, [refused], observations, AFTER)
    await settleWatches(deps, store, [refused], observations, AFTER)

    expect(reverts()).toHaveLength(0)
    expect(api.callsTo('revertPullRequest')).toHaveLength(1)
    expect(status.get(1)).toBe('reverted')
    expect(api.answered('commentOnIssue')[0][1]).toContain('GitHub did not open the revert')
  })
})
