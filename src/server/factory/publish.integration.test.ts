import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { delivery, finding, ingress, publication, repository, stageEvent, task } from '../db/schema'
import type { GithubApp } from '../github/app'
import { FakeGithub, type FakePullRequest } from '../../test/fake-github'
import type {
  ChangedFile,
  CommitChecks,
  OpenPullRequest,
  PublishedRelease,
  TagWorkflowRun,
} from '../github/pulls'

import { release } from './deliver'
import { pollPublications } from './publish'
import { NO_RUN_MS } from './tag-publication'
import { shipContained } from './ship'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

const STARTED = new Date('2026-11-11T12:00:00Z')
const green: CommitChecks = {
  checkRuns: [{ name: 'CI', status: 'completed', conclusion: 'success' }],
  statuses: 'none',
}

const REPO = 'getloopscale/loop-ui'
const VERSION_MERGE = 'version-merge'
/** The commits whose checks the publication step reads: the heads it may merge, and the promotion. */
const CHECKED = ['version-head', 'second-head', 'promoted1', 'main-head']

/** GitHub as the publication step sees it. */
let api = new FakeGithub()
const repo = () => api.repo(REPO)

/** Sets what the checks say on every commit the step reads: these runs and nothing else. */
const checks = (seen: CommitChecks) => {
  for (const sha of CHECKED) {
    repo().clearChecks(sha)
    for (const run of seen.checkRuns) repo().checkRun(sha, run)
  }
}
/** Sets the full releases the repository has published. */
const releasesAre = (...list: PublishedRelease[]) => {
  repo().releases.length = 0
  for (const release of list) repo().release(release)
}
/** Sets the open pull requests GitHub holds besides the Version Packages one. */
const open = (...list: OpenPullRequest[]) => {
  for (const pull of list) repo().pullRequest(pull)
}
/**
 * Sets what the Version Packages merge (`version-merge`) changed: each file as it was on its first parent
 * and as the merge left it.
 */
const versionFiles = (files: Record<string, { before: string; after: string }>) => {
  const side = (pick: 'before' | 'after') =>
    Object.fromEntries(Object.entries(files).map(([path, f]) => [path, f[pick]]))
  repo().files(`${VERSION_MERGE}^`, side('before')).files(VERSION_MERGE, side('after'))
}
/**
 * Sets what the merge `sha` changed: one source file of the package in `dir`, named `name`, in a
 * repository that publishes with changesets.
 */
const mergeChanges = (sha: string, dir: string, name: string) => {
  const source = `${dir}/src/index.ts`
  repo()
    .compare(`${sha}^`, sha, [{ path: source, status: 'modified' }])
    .files(sha, {
      [`${dir}/package.json`]: JSON.stringify({ name, version: '1.0.0' }),
      [source]: 'export {}',
      '.changeset/config.json': '{}',
    })
}
const merges = () =>
  api.callsTo('mergePullRequest').map(([number, sha, merge]) => ({ number, sha, merge }))
/** The pull requests GitHub was asked for: by head, and as `head -> base` for the open ones. */
const asked = () =>
  api.calls.flatMap((call) => {
    if (call.method === 'findPullRequest') return [call.args[0]]
    if (call.method === 'openPullRequestsBetween') return [`${call.args[0]} -> ${call.args[1]}`]
    return []
  })
const comments = () => api.answered('commentOnIssue').map(([issue, body]) => ({ issue, body }))
const closed = () => api.answered('closeIssue').map(([issue]) => issue)
/** The releases the factory created. */
const created = () => api.callsTo('createRelease').map(([release]) => release)
/** The comparisons asked for, as `base...head`. */
const compared = () => api.callsTo('changedFiles').map(([base, head]) => `${base}...${head}`)
/** The commits whose checks were read. */
const checksRead = () => api.callsTo('commitChecks').map(([sha]) => sha)
/** The branch comparisons asked for, as `base...head`. */
const branchesRead = () => api.callsTo('branchAhead').map(([base, head]) => `${base}...${head}`)
/** The pull requests the factory opened. */
const opened = () => api.callsTo('openPullRequest').map(([pull]) => pull)

beforeEach(async () => {
  await getPool().query(
    'truncate table finding, repository, publication, watch, delivery, decision, question, review, evidence, stage_event, task, ingress restart identity cascade',
  )
  api = new FakeGithub()
  // GitHub merges at the moment of the promotion, and the next pull request it opens is #1975.
  api.now = () => STARTED
  repo().prepare().nextNumber = 1975
  checks(green)
})

const github: GithubApp = { installationToken: async () => ({ token: 't', expiresAt: new Date() }) }
/** A minute after the promotion: the release workflow has had no time to run. */
const SOON = new Date(STARTED.getTime() + 60_000)
const deps = (now = SOON) => ({ db: getDb(), github, api, now: () => now })

let seeded = 0
async function seedTask(stage: 'done' | 'released', mergedSha: string | null = `m${seeded + 1}`) {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `p-${++seeded}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'c',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: 'getloopscale/loop-ui',
      issueNumber: 100 + seeded,
      issueTitle: `issue ${seeded}`,
      stage,
      mergedSha,
    })
    .returning({ id: task.id })
  return t.id
}

async function waitingPublication() {
  const released = await seedTask('released')
  await getDb().insert(delivery).values({
    taskId: released,
    kind: 'prerelease',
    tag: 'pre/101-abc1234',
    url: 'https://github.com/getloopscale/loop-ui/releases/tag/pre/101-abc1234',
    sha: 'abc1234',
    actor: 'factory',
  })
  await getDb().insert(publication).values({
    taskId: released,
    repository: 'getloopscale/loop-ui',
    releaseBranch: 'main',
    promotedSha: 'promoted1',
    actor: 'human',
    startedAt: STARTED,
  })
  return released
}

/** Sets how the Version Packages pull request stands on GitHub. A merged one has its merge commit. */
const versionPr = (fields: Partial<FakePullRequest> = {}) =>
  repo().pullRequest({
    number: 180,
    headRef: 'changeset-release/main',
    baseRef: 'main',
    headSha: 'version-head',
    ...(fields.merged ? { mergeCommitSha: VERSION_MERGE } : {}),
    ...fields,
  })
const published = (tag: string): PublishedRelease => ({
  tag,
  url: `https://github.com/getloopscale/loop-ui/releases/tag/${encodeURIComponent(tag)}`,
  publishedAt: new Date('2026-11-11T12:30:00Z'),
})
const row = async () => (await getDb().select().from(publication))[0]

describe('publishing a changesets release', () => {
  it('waits, saying so, while the release workflow has not opened the Version Packages pull request', async () => {
    await waitingPublication()

    const result = await pollPublications(deps())

    expect(result).toMatchObject({ merged: [], published: [], waiting: 1 })
    expect(asked()).toEqual(['changeset-release/main'])
    expect(await row()).toMatchObject({ status: 'waiting', versionPullRequest: null })
    expect((await row()).detail).toMatch(/no Version Packages pull request yet/)
  })

  it('merges the Version Packages pull request once its checks are green, pinned to the head it saw', async () => {
    await waitingPublication()
    versionPr()

    const result = await pollPublications(deps())

    expect(result.merged).toHaveLength(1)
    expect(merges()).toEqual([{ number: 180, sha: 'version-head', merge: { method: 'merge' } }])
    expect(await row()).toMatchObject({ status: 'waiting', versionPullRequest: 180 })
    expect((await row()).detail).toMatch(
      /merged .*#180 for human.*waiting for the release workflow/,
    )
  })

  it('does not merge while the checks are red, pending or missing, or the pull request is a draft', async () => {
    await waitingPublication()
    const cases: [Partial<FakePullRequest>, CommitChecks, RegExp][] = [
      [
        {},
        {
          checkRuns: [{ name: 'CI', status: 'completed', conclusion: 'failure' }],
          statuses: 'none',
        },
        /checks failed on .*#180: CI/,
      ],
      [
        {},
        { checkRuns: [{ name: 'CI', status: 'in_progress', conclusion: null }], statuses: 'none' },
        /not green yet/,
      ],
      [{}, { checkRuns: [], statuses: 'none' }, /not green yet/],
      [{ draft: true }, green, /draft/],
      [{ state: 'closed' }, green, /closed without being merged/],
    ]
    for (const [fields, seen, why] of cases) {
      versionPr(fields)
      checks(seen)
      expect((await pollPublications(deps())).waiting).toBe(1)
      expect((await row()).detail).toMatch(why)
    }
    expect(merges()).toEqual([])
  })

  describe('when the release branch requires status checks', () => {
    const optionalRed: CommitChecks = {
      checkRuns: [
        { name: 'CI', status: 'completed', conclusion: 'success' },
        { name: 'dep-check / suite', status: 'completed', conclusion: 'failure' },
      ],
      statuses: 'none',
    }

    it('merges it when the required checks pass and only a check the branch does not require failed', async () => {
      repo().required.set('main', ['CI'])
      await waitingPublication()
      versionPr()
      checks(optionalRed)

      expect((await pollPublications(deps())).merged).toHaveLength(1)
      expect(merges()).toEqual([{ number: 180, sha: 'version-head', merge: { method: 'merge' } }])
    })

    it('waits while a required check failed, runs or has not reported, whatever the others say', async () => {
      repo().required.set('main', ['CI', 'Lint'])
      await waitingPublication()
      versionPr()
      const cases: [CommitChecks, RegExp][] = [
        [
          {
            checkRuns: [
              { name: 'CI', status: 'completed', conclusion: 'failure' },
              { name: 'Lint', status: 'completed', conclusion: 'success' },
            ],
            statuses: 'none',
          },
          /checks failed on .*#180: CI/,
        ],
        [
          {
            checkRuns: [
              { name: 'CI', status: 'in_progress', conclusion: null },
              { name: 'Lint', status: 'completed', conclusion: 'success' },
            ],
            statuses: 'none',
          },
          /not green yet/,
        ],
        [optionalRed, /not green yet/],
      ]
      for (const [seen, why] of cases) {
        checks(seen)
        expect((await pollPublications(deps())).waiting).toBe(1)
        expect((await row()).detail).toMatch(why)
      }
      expect(merges()).toEqual([])
    })

    it('waits, saying so, while the Version Packages pull request conflicts with the release branch', async () => {
      repo().required.set('main', ['CI'])
      await waitingPublication()
      versionPr({ mergeableState: 'dirty' })

      expect((await pollPublications(deps())).waiting).toBe(1)
      expect((await row()).detail).toMatch(/Version Packages #180 conflicts with main/)
      expect(merges()).toEqual([])
    })
  })

  it('takes a Version Packages pull request a person merged after the promotion, and ignores an older one', async () => {
    await waitingPublication()
    versionPr({
      state: 'closed',
      merged: true,
      mergedAt: new Date('2026-09-25T21:12:10Z'),
    })
    await pollPublications(deps())
    expect((await row()).versionPullRequest).toBeNull()

    versionPr({
      state: 'closed',
      merged: true,
      mergedAt: new Date('2026-11-11T12:10:00Z'),
    })
    await pollPublications(deps())
    expect((await row()).versionPullRequest).toBe(180)
    expect(merges()).toEqual([])
  })

  it('names the published versions, releases every task whose work was promoted, and closes their issues', async () => {
    const released = await waitingPublication()
    const alsoShipped = await seedTask('done', 'shipped1')
    const notYet = await seedTask('done', 'later1')
    const notIntegrated = await seedTask('done', null)
    repo().unreachable.add('later1')
    const [first] = await getDb().select().from(task).where(eq(task.id, released))
    mergeChanges(first.mergedSha!, 'packages/ui', '@getloopscale/loopzero-ui')
    mergeChanges('shipped1', 'packages/ui', '@getloopscale/loopzero-ui')
    versionPr()
    releasesAre(
      published('@getloopscale/loopzero-ui@1.13.0'),
      published('pre/7-abc'),
      published('v9.9.9'),
    )

    const result = await pollPublications(deps())

    expect(result.published).toHaveLength(1)
    expect(await row()).toMatchObject({
      status: 'published',
      tags: ['@getloopscale/loopzero-ui@1.13.0'],
    })
    const stageOf = async (id: number) =>
      (await getDb().select().from(task).where(eq(task.id, id)))[0].stage
    expect(await stageOf(released)).toBe('released')
    expect(await stageOf(alsoShipped)).toBe('released')
    expect(await stageOf(notYet)).toBe('done')
    expect(await stageOf(notIntegrated)).toBe('done')
    const releases = await getDb().select().from(delivery).where(eq(delivery.kind, 'release'))
    expect(releases.map((d) => [d.taskId, d.tag, d.actor]).sort()).toEqual(
      [
        [released, '@getloopscale/loopzero-ui@1.13.0', 'human'],
        [alsoShipped, '@getloopscale/loopzero-ui@1.13.0', 'human'],
      ].sort(),
    )
    const issueOf = async (id: number) =>
      (await getDb().select().from(task).where(eq(task.id, id)))[0].issueNumber
    const shippedIssues = [await issueOf(released), await issueOf(alsoShipped)].sort()
    expect(closed().sort()).toEqual(shippedIssues)
    expect(
      comments()
        .map((c) => c.issue)
        .sort(),
    ).toEqual(shippedIssues)
    expect(comments()[0].body).toContain('Available in `@getloopscale/loopzero-ui@1.13.0`')
    const events = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, alsoShipped))
    expect(events.at(-1)?.detail).toMatchObject({
      tag: '@getloopscale/loopzero-ui@1.13.0',
      actor: 'human',
    })
  })

  it('releases the task of a publication its promotion superseded, and not one that failed for itself whose package this release does not publish', async () => {
    /** A publication of an earlier promotion that ended without publishing anything, with this detail. */
    const ended = async (mergedSha: string, detail: string) => {
      const id = await seedTask('released', mergedSha)
      await getDb()
        .insert(publication)
        .values({
          taskId: id,
          repository: REPO,
          releaseBranch: 'main',
          promotedSha: `${mergedSha}-promotion`,
          actor: 'agent:coordinator',
          status: 'failed',
          detail,
          startedAt: new Date(STARTED.getTime() - 3_600_000),
        })
      return id
    }
    const superseded = await ended(
      'old1',
      'superseded by the promotion promote of task 9: checks failed on Version Packages #170: CI',
    )
    const failed = await ended(
      'old2',
      'the release workflow opened no Version Packages pull request',
    )
    mergeChanges('old2', 'packages/core', '@getloopscale/loopzero-core')
    await waitingPublication()
    versionPr()
    releasesAre(published('@getloopscale/loopzero-ui@1.13.0'))

    await pollPublications(deps())

    const releases = await getDb().select().from(delivery).where(eq(delivery.kind, 'release'))
    expect(releases.filter((d) => d.taskId === superseded)).toMatchObject([
      { tag: '@getloopscale/loopzero-ui@1.13.0', sha: 'promoted1' },
    ])
    expect(releases.filter((d) => d.taskId === failed)).toEqual([])
    const issueOf = async (id: number) =>
      (await getDb().select().from(task).where(eq(task.id, id)))[0].issueNumber
    expect(closed()).toContain(await issueOf(superseded))
    expect(closed()).not.toContain(await issueOf(failed))

    // Released once: a later release does not carry it again.
    await shipContained(deps(), {
      repository: REPO,
      token: 't',
      promotedSha: 'promoted2',
      releaseBranch: 'main',
      askedTaskId: failed,
      actor: 'human',
      tags: [published('@getloopscale/loopzero-ui@1.14.0')],
    })
    const later = await getDb()
      .select()
      .from(delivery)
      .where(eq(delivery.tag, '@getloopscale/loopzero-ui@1.14.0'))
    expect(later.map((d) => d.taskId)).toEqual([failed])
  })

  describe('a task of a publication that failed for itself', () => {
    /** A task released by a publication that ended without publishing anything, its merge changing `name`. */
    const failedFor = async (mergedSha: string, name: string) => {
      const id = await seedTask('released', mergedSha)
      await getDb()
        .insert(publication)
        .values({
          taskId: id,
          repository: REPO,
          releaseBranch: 'main',
          promotedSha: `${mergedSha}-promotion`,
          actor: 'agent:coordinator',
          status: 'failed',
          detail: 'the release workflow opened no Version Packages pull request',
          startedAt: new Date(STARTED.getTime() - 3_600_000),
        })
      mergeChanges(mergedSha, 'packages/ui', name)
      return id
    }
    const issueState = (state: 'open' | 'closed') => ({
      ...deps(),
      fetchIssue: async (_repo: string, n: number) => ({
        number: n,
        title: '',
        body: '',
        labels: [],
        state,
      }),
    })
    const issueOf = async (id: number) =>
      (await getDb().select().from(task).where(eq(task.id, id)))[0].issueNumber
    const releasesOf = async (id: number) =>
      (await getDb().select().from(delivery).where(eq(delivery.kind, 'release'))).filter(
        (d) => d.taskId === id,
      )

    it('is released by the next release that publishes its package, and its open issue closed with the version', async () => {
      const failed = await failedFor('old3', '@getloopscale/loopzero-ui')
      await waitingPublication()
      versionPr()
      releasesAre(published('@getloopscale/loopzero-ui@1.13.0'))

      await pollPublications(issueState('open'))

      expect(await releasesOf(failed)).toMatchObject([{ tag: '@getloopscale/loopzero-ui@1.13.0' }])
      const issue = await issueOf(failed)
      expect(closed()).toContain(issue)
      const told = comments().find((c) => c.issue === issue)
      expect(told?.body).toContain('Available in `@getloopscale/loopzero-ui@1.13.0`')
    })

    it('is released without a comment when a person already closed its issue', async () => {
      const failed = await failedFor('old4', '@getloopscale/loopzero-ui')
      await waitingPublication()
      versionPr()
      releasesAre(published('@getloopscale/loopzero-ui@1.13.0'))

      await pollPublications(issueState('closed'))

      expect(await releasesOf(failed)).toHaveLength(1)
      const issue = await issueOf(failed)
      expect(comments().map((c) => c.issue)).not.toContain(issue)
      expect(closed()).not.toContain(issue)
    })
  })

  it('releases a task resolved with no change whose commit the promotion carries, and leaves one it does not', async () => {
    await waitingPublication()
    const carried = await seedTask('done', null)
    const notYet = await seedTask('done', null)
    await getDb().update(task).set({ resolvedSha: 'resolved1' }).where(eq(task.id, carried))
    await getDb().update(task).set({ resolvedSha: 'later2' }).where(eq(task.id, notYet))
    repo().unreachable.add('later2')
    versionPr()
    releasesAre(published('@getloopscale/loopzero-ui@1.13.0'))

    const withIssues = {
      ...deps(),
      fetchIssue: async (_repo: string, n: number) => ({
        number: n,
        title: '',
        body: '',
        labels: [],
        state: 'closed' as const,
      }),
    }
    await pollPublications(withIssues)

    const stageOf = async (id: number) =>
      (await getDb().select().from(task).where(eq(task.id, id)))[0].stage
    expect(await stageOf(carried)).toBe('released')
    expect(await stageOf(notYet)).toBe('done')
    const events = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, carried))
    expect(events.at(-1)?.detail).toEqual({
      actor: 'human',
      releaseBranch: 'main',
      resolvedSha: 'resolved1',
      mergeSha: 'promoted1',
      tag: '@getloopscale/loopzero-ui@1.13.0',
      url: 'https://github.com/getloopscale/loop-ui/releases/tag/%40getloopscale%2Floopzero-ui%401.13.0',
      // Resolved with no change, the task is in no published package of its own (#1193).
      versions: [],
    })
    expect(await getDb().select().from(delivery).where(eq(delivery.taskId, carried))).toEqual([])
  })

  it('waits for the release workflow after the merge, and does not release anything before it publishes', async () => {
    await waitingPublication()
    const other = await seedTask('done', 'shipped1')
    versionPr()
    releasesAre({
      ...published('@getloopscale/loopzero-ui@1.12.2'),
      publishedAt: new Date('2026-09-25'),
    })

    expect((await pollPublications(deps())).waiting).toBe(1)
    expect((await row()).status).toBe('waiting')
    expect((await getDb().select().from(task).where(eq(task.id, other)))[0].stage).toBe('done')
    expect(closed()).toEqual([])
  })

  describe('when the release workflow opens a second Version Packages pull request', () => {
    const mergedFirst = () =>
      versionPr({ state: 'closed', merged: true, mergedAt: new Date('2026-11-11T12:10:00Z') })
    const second = (fields: Partial<FakePullRequest> = {}) =>
      repo().pullRequest({
        number: 190,
        headRef: 'changeset-release/main',
        baseRef: 'main',
        headSha: 'second-head',
        ...fields,
      })
    const recorded = async () => {
      await waitingPublication()
      await getDb().update(publication).set({ versionPullRequest: 180 })
    }

    it('merges it pinned to its head and records it on the publication', async () => {
      await recorded()
      mergedFirst()
      second()
      repo().holds('second-head', [VERSION_MERGE])

      const result = await pollPublications(deps())

      expect(result.merged).toHaveLength(1)
      expect(merges()).toEqual([{ number: 190, sha: 'second-head', merge: { method: 'merge' } }])
      expect(await row()).toMatchObject({ status: 'waiting', versionPullRequest: 190 })
    })

    it('merges nothing and names it while it is red or a draft', async () => {
      await recorded()
      mergedFirst()
      second({ draft: true })
      repo().holds('second-head', [VERSION_MERGE])

      await pollPublications(deps())

      expect(merges()).toEqual([])
      expect((await row()).detail).toMatch(/Version Packages #190.* is a draft/)
    })

    it('ignores one whose head does not hold the recorded merge', async () => {
      await recorded()
      mergedFirst()
      second()
      repo().holds('second-head', ['other'])

      await pollPublications(deps())

      expect(merges()).toEqual([])
      expect(await row()).toMatchObject({ status: 'waiting', versionPullRequest: 180 })
    })

    it('fails, saying so, when no release appears within the window after the last merge', async () => {
      await recorded()
      mergedFirst()

      const result = await pollPublications(deps(new Date('2026-11-11T12:50:00Z')))

      expect(result.failed).toEqual([(await row()).id])
      expect(await row()).toMatchObject({ status: 'failed' })
      expect((await row()).detail).toMatch(/no release appeared 30 minutes after .*#180/)
    })
  })

  describe('when the Version Packages merge versioned several packages', () => {
    const bump = (name: string, from: string, to: string) => ({
      before: `{"name":"${name}","version":"${from}"}`,
      after: `{"name":"${name}","version":"${to}"}`,
    })
    const ALL = [
      '@getloopscale/loopzero-gateway-yuanbao@0.1.1',
      '@getloopscale/loopzero-gateway-slack@0.5.1',
      '@getloopscale/loopzero-gateway@0.16.1',
    ]
    beforeEach(() => {
      versionPr({
        state: 'closed',
        merged: true,
        mergedAt: new Date('2026-11-11T12:10:00Z'),
      })
      versionFiles({
        'packages/gateway/package.json': bump('@getloopscale/loopzero-gateway', '0.16.0', '0.16.1'),
        'packages/gateway/CHANGELOG.md': { before: '', after: '## 0.16.1' },
        'packages/slack/package.json': bump(
          '@getloopscale/loopzero-gateway-slack',
          '0.5.0',
          '0.5.1',
        ),
        'packages/yuanbao/package.json': bump(
          '@getloopscale/loopzero-gateway-yuanbao',
          '0.1.0',
          '0.1.1',
        ),
        'examples/demo/package.json': {
          before: '{"name":"demo","version":"0.1.0","private":true}',
          after: '{"name":"demo","version":"0.1.1","private":true}',
        },
      })
    })
    /** Twenty minutes after the Version Packages merge: the release workflow may still be publishing. */
    const STILL_RUNNING = new Date('2026-11-11T12:30:00Z')
    /** Forty minutes after it: past the bounded wait. */
    const PAST_THE_WAIT = new Date('2026-11-11T12:50:00Z')

    it('keeps waiting while one of the versioned packages has no release yet', async () => {
      await waitingPublication()
      const other = await seedTask('done', 'shipped1')
      releasesAre(...ALL.slice(0, 2).map(published))

      const result = await pollPublications(deps(STILL_RUNNING))

      expect(result).toMatchObject({ published: [], waiting: 1 })
      expect(await row()).toMatchObject({ status: 'waiting', tags: null })
      expect((await row()).detail).toMatch(
        /waiting for the release workflow to publish @getloopscale\/loopzero-gateway@0\.16\.1$/,
      )
      expect((await getDb().select().from(task).where(eq(task.id, other)))[0].stage).toBe('done')
      expect(closed()).toEqual([])
      expect(comments()).toEqual([])
    })

    it('publishes with every tag once each versioned package has its release', async () => {
      const waiting = await waitingPublication()
      const [t] = await getDb().select().from(task).where(eq(task.id, waiting))
      const sha = t.mergedSha!
      const dirs = {
        'packages/gateway': '@getloopscale/loopzero-gateway',
        'packages/slack': '@getloopscale/loopzero-gateway-slack',
        'packages/yuanbao': '@getloopscale/loopzero-gateway-yuanbao',
      }
      repo()
        .compare(
          `${sha}^`,
          sha,
          Object.keys(dirs).map((d) => ({
            path: `${d}/src/index.ts`,
            status: 'modified' as const,
          })),
        )
        .files(sha, {
          ...Object.fromEntries(
            Object.entries(dirs).map(([d, name]) => [
              `${d}/package.json`,
              JSON.stringify({ name, version: '1.0.0' }),
            ]),
          ),
          '.changeset/config.json': '{}',
        })
      releasesAre(...ALL.map(published))

      const result = await pollPublications(deps(STILL_RUNNING))

      expect(result.published).toHaveLength(1)
      expect((await row()).status).toBe('published')
      expect([...((await row()).tags ?? [])].sort()).toEqual([...ALL].sort())
      expect((await row()).detail).not.toMatch(/no release for/)
      for (const tag of ALL) expect(comments()[0].body).toContain(`\`${tag}\``)
    })

    it('publishes with what exists after the bounded wait, naming the package with no release', async () => {
      await waitingPublication()
      releasesAre(...ALL.slice(0, 2).map(published))

      const result = await pollPublications(deps(PAST_THE_WAIT))

      expect(result.published).toHaveLength(1)
      expect([...((await row()).tags ?? [])].sort()).toEqual(ALL.slice(0, 2).sort())
      expect((await row()).detail).toMatch(
        /no release for @getloopscale\/loopzero-gateway@0\.16\.1 30 minutes after the Version Packages merge/,
      )
      expect(closed()).toHaveLength(1)
    })

    it('records why it cannot tell the releases apart when GitHub names no merge commit for the merged pull request', async () => {
      await waitingPublication()
      releasesAre(...ALL.map(published))
      versionPr({
        state: 'closed',
        merged: true,
        mergedAt: new Date('2026-11-11T12:10:00Z'),
        mergeCommitSha: undefined,
      })

      const result = await pollPublications(deps(STILL_RUNNING))

      expect(result.errors).toEqual([expect.stringMatching(/#180 .*no merge commit/)])
      expect(await row()).toMatchObject({ status: 'waiting' })
    })
  })

  it('releases each task once, when a pass that already published runs again', async () => {
    await waitingPublication()
    await seedTask('done', 'shipped1')
    versionPr()
    releasesAre(published('@getloopscale/loopzero-ui@1.13.0'))
    await pollPublications(deps())
    await getDb().update(publication).set({ status: 'waiting' })

    await pollPublications(deps())

    expect(await getDb().select().from(delivery).where(eq(delivery.kind, 'release'))).toHaveLength(
      2,
    )
    expect(closed()).toHaveLength(2)
  })

  it('publishes and releases every task when one issue cannot be closed, and records why on that task', async () => {
    const released = await waitingPublication()
    const refusing = await seedTask('done', 'shipped1')
    const refusedIssue = (await getDb().select().from(task).where(eq(task.id, refusing)))[0]
      .issueNumber
    versionPr()
    releasesAre(published('@getloopscale/loopzero-ui@1.13.0'))
    api.fail('closeIssue', new Error(`GitHub answered 403 closing #${refusedIssue}`), {
      when: (issue) => issue === refusedIssue,
    })

    const result = await pollPublications(deps())

    expect(result.published).toHaveLength(1)
    expect(result.errors).toEqual([])
    expect(await row()).toMatchObject({ status: 'published' })
    expect((await row()).detail).toContain(`#${refusedIssue}: GitHub answered 403`)
    const stageOf = async (id: number) =>
      (await getDb().select().from(task).where(eq(task.id, id)))[0].stage
    expect(await stageOf(released)).toBe('released')
    expect(await stageOf(refusing)).toBe('released')
    const events = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, refusing))
    expect(events.at(-1)?.detail).toMatchObject({
      issueError: expect.stringContaining('403'),
    })
  })

  it('records why a publication cannot go on, and keeps looking at the others', async () => {
    await waitingPublication()
    api.fail(
      'findPullRequest',
      new Error('GitHub answered 502 listing pull requests of getloopscale/loop-ui'),
    )

    const result = await pollPublications(deps())

    expect(result.errors).toEqual([expect.stringMatching(/502/)])
    expect((await row()).detail).toMatch(/502/)
    expect((await row()).status).toBe('waiting')
  })
})

const issueOf = async (id: number) =>
  (await getDb().select().from(task).where(eq(task.id, id)))[0].issueNumber

describe('publishing a tag the factory pushed', () => {
  const TAG = 'v1.2.3'
  const run = (over: Partial<TagWorkflowRun> = {}): TagWorkflowRun => ({
    name: 'Release',
    status: 'completed',
    conclusion: 'success',
    headSha: 'promoted1',
    url: 'https://github.com/getloopscale/loop-ui/actions/runs/1',
    ...over,
  })
  /** The task a tag release was asked for, with the publication that waits for the workflow of its tag. */
  async function tagPublication() {
    const id = await seedTask('released')
    await getDb()
      .insert(publication)
      .values({
        taskId: id,
        repository: REPO,
        releaseBranch: 'main',
        promotedSha: 'promoted1',
        actor: 'human',
        kind: 'tag',
        tag: TAG,
        tagUrl: `https://github.com/getloopscale/loop-ui/releases/tag/${TAG}`,
        startedAt: STARTED,
      })
    return id
  }
  const releasesOf = () => getDb().select().from(delivery).where(eq(delivery.kind, 'release'))
  const stageOf = async (id: number) =>
    (await getDb().select().from(task).where(eq(task.id, id)))[0].stage

  it('waits, and releases and closes nothing, while the workflow has not started or still runs', async () => {
    const id = await tagPublication()
    const contained = await seedTask('done', 'shipped1')

    expect((await pollPublications(deps())).waiting).toBe(1)
    expect((await row()).detail).toContain('to start')
    repo().tagRuns.set(TAG, [run({ status: 'in_progress', conclusion: null })])
    expect((await pollPublications(deps())).waiting).toBe(1)
    expect((await row()).detail).toContain('to finish')

    expect(await releasesOf()).toEqual([])
    expect(closed()).toEqual([])
    expect(await stageOf(contained)).toBe('done')
    expect(await stageOf(id)).toBe('released')
    expect((await row()).status).toBe('waiting')
  })

  it('releases every contained task once the workflow succeeded, naming the tag, and does not do it twice', async () => {
    const id = await tagPublication()
    const contained = await seedTask('done', 'shipped1')
    const later = await seedTask('done', 'later1')
    repo().unreachable.add('later1')
    repo().tagRuns.set(TAG, [run()])

    const result = await pollPublications(deps())
    await pollPublications(deps())

    expect(result.published).toHaveLength(1)
    expect(await row()).toMatchObject({ status: 'published', tags: [TAG] })
    expect((await releasesOf()).map((d) => [d.taskId, d.tag]).sort()).toEqual(
      [
        [id, TAG],
        [contained, TAG],
      ].sort(),
    )
    expect(await stageOf(contained)).toBe('released')
    expect(await stageOf(later)).toBe('done')
    expect(closed()).toHaveLength(2)
    expect(comments()).toHaveLength(2)
    expect(comments()[0].body).toContain(`Available in \`${TAG}\``)
  })

  it('fails the publication with the reason on the task, closes nothing, and lets the next release carry its tasks', async () => {
    const id = await tagPublication()
    repo().tagRuns.set(TAG, [run({ conclusion: 'failure' })])

    const result = await pollPublications(deps())

    expect(result.failed).toHaveLength(1)
    expect(await row()).toMatchObject({ status: 'failed' })
    expect((await row()).detail).toContain('the workflow run of v1.2.3 failed')
    const events = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, id))
    expect(events.at(-1)?.detail).toMatchObject({ published: false, tag: TAG })
    expect(await releasesOf()).toEqual([])
    expect(closed()).toEqual([])

    // The release that follows, by another task, carries the task of the failed publication too.
    const next = await seedTask('done', 'next1')
    await shipContained(deps(), {
      repository: REPO,
      token: 't',
      promotedSha: 'promoted2',
      releaseBranch: 'main',
      askedTaskId: next,
      actor: 'human',
      tags: [published('v1.2.4')],
    })
    expect((await releasesOf()).map((d) => [d.taskId, d.tag]).sort()).toEqual(
      [
        [id, 'v1.2.4'],
        [next, 'v1.2.4'],
      ].sort(),
    )
  })

  it('fails when no workflow ran for the tag within the time it is given', async () => {
    await tagPublication()

    const result = await pollPublications(deps(new Date(STARTED.getTime() + NO_RUN_MS)))

    expect(result.failed).toHaveLength(1)
    expect((await row()).detail).toContain('no workflow ran')
  })

  it('cannot start a second publication on the task of one that failed: that task is released and asks for no release', async () => {
    const id = await tagPublication()
    repo().tagRuns.set(TAG, [run({ conclusion: 'failure' })])
    await pollPublications(deps())

    await expect(
      release({ db: getDb(), github, api }, id, { bump: 'patch', actor: 'human' }),
    ).rejects.toThrow()
    expect(await getDb().select().from(publication)).toHaveLength(1)
  })
})

describe('a publication whose release run finished without a Version Packages pull request', () => {
  /** An hour after the promotion: the release run on the promoted commit has long finished. */
  const LATER = new Date(STARTED.getTime() + 60 * 60_000)
  const modified = (path: string): ChangedFile => ({ path, status: 'modified' })
  /** loopzero-plugins after #269: the promotion changed CI and the changelog, no package. */
  function promotionOutsidePackages() {
    repo().compare('promoted1^', 'promoted1', [
      modified('.github/workflows/ci.yml'),
      modified('CHANGELOG.md'),
    ])
    repo().files('promoted1', {
      'package.json': '{"name":"loopzero-plugins","private":true}',
      '.changeset/config.json': '{"ignore":[]}',
      'packages/voice/package.json': '{"name":"@getloopscale/loopzero-plugin-voice"}',
    })
    for (const tag of ['v0.2.0', 'v0.3.0']) repo().tags.add(tag)
  }
  const stageOf = async (id: number) =>
    (await getDb().select().from(task).where(eq(task.id, id)))[0].stage
  const lastEvent = async (id: number) =>
    (await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, id))).at(-1)

  it('ends as the factory release of the promoted commit when the promotion changes no package changesets publishes', async () => {
    const askedFor = await waitingPublication()
    const contained = await seedTask('done', 'shipped1')
    promotionOutsidePackages()
    // Version Packages #250 merged before this promotion: it belongs to the earlier release.
    versionPr({
      number: 250,
      state: 'closed',
      merged: true,
      mergedAt: new Date('2026-11-11T11:11:04Z'),
    })

    const result = await pollPublications(deps(LATER))

    expect(result).toMatchObject({ published: [expect.any(Number)], waiting: 0, errors: [] })
    expect(checksRead()).toEqual(['promoted1'])
    expect(compared()).toEqual(['promoted1^...promoted1'])
    expect(created()).toEqual([
      expect.objectContaining({ tag: 'v0.3.1', sha: 'promoted1', prerelease: false }),
    ])
    expect(await row()).toMatchObject({ status: 'published', tags: ['v0.3.1'] })
    expect((await row()).detail).toMatch(
      /release workflow finished on promote without a Version Packages pull request.*v0\.3\.1/,
    )
    expect(await stageOf(askedFor)).toBe('released')
    expect(await stageOf(contained)).toBe('released')
    expect((await lastEvent(askedFor))?.detail).toMatchObject({ tag: 'v0.3.1', actor: 'human' })
    expect(closed()).toHaveLength(2)
    expect(comments()[0].body).toContain('Available in `v0.3.1`')
    expect(merges()).toEqual([])
  })

  it('releases a resolved anchor with no pre-release, and closes its issue, when the factory ends the publication', async () => {
    // `release()` claimed it: `released`, with no stage event yet.
    const anchor = await seedTask('released', null)
    await getDb().update(task).set({ resolvedSha: 'res0001' }).where(eq(task.id, anchor))
    await getDb().insert(publication).values({
      taskId: anchor,
      repository: 'getloopscale/loop-ui',
      releaseBranch: 'main',
      promotedSha: 'promoted1',
      actor: 'human',
      startedAt: STARTED,
    })
    promotionOutsidePackages()
    const withIssues = {
      ...deps(LATER),
      fetchIssue: async (_repo: string, n: number) => ({
        number: n,
        title: '',
        body: '',
        labels: [],
        state: 'open' as const,
      }),
    }

    const result = await pollPublications(withIssues)

    expect(result).toMatchObject({ published: [expect.any(Number)], errors: [] })
    expect(created().map((r) => r.tag)).toEqual(['v0.3.1'])
    expect((await lastEvent(anchor))?.detail).toMatchObject({ tag: 'v0.3.1', actor: 'human' })
    expect(closed()).toEqual([await issueOf(anchor)])
  })

  it('makes one tag: a pass that runs again after the tag was made takes the same version', async () => {
    await waitingPublication()
    promotionOutsidePackages()
    await getDb()
      .update(publication)
      .set({ tags: ['v0.3.1'] })
    repo().tags.add('v0.3.1')

    await pollPublications(deps(LATER))

    expect(created().map((r) => r.tag)).toEqual(['v0.3.1'])
    expect(await row()).toMatchObject({ status: 'published', tags: ['v0.3.1'] })
  })

  it('keeps waiting before the grace window, while the run still goes, and while no check reported', async () => {
    await waitingPublication()
    promotionOutsidePackages()

    expect((await pollPublications(deps())).waiting).toBe(1)
    expect(checksRead()).toEqual([])
    expect((await row()).detail).toMatch(/no Version Packages pull request yet/)

    checks({
      checkRuns: [{ name: 'Release via Changesets', status: 'in_progress', conclusion: null }],
      statuses: 'none',
    })
    expect((await pollPublications(deps(LATER))).waiting).toBe(1)
    expect((await row()).detail).toMatch(/the checks on promote still run/)

    checks({ checkRuns: [], statuses: 'none' })
    expect((await pollPublications(deps(LATER))).waiting).toBe(1)
    expect((await row()).detail).toMatch(/no check has reported on promote\b/)

    expect(await row()).toMatchObject({ status: 'waiting', tags: null })
    expect(created()).toEqual([])
  })

  it('fails, visibly on its task, when the run on the promoted commit failed', async () => {
    const askedFor = await waitingPublication()
    promotionOutsidePackages()
    checks({
      checkRuns: [
        { name: 'Release via Changesets', status: 'completed', conclusion: 'failure' },
        { name: 'CI', status: 'completed', conclusion: 'success' },
      ],
      statuses: 'none',
    })

    const result = await pollPublications(deps(LATER))

    expect(result).toMatchObject({ failed: [expect.any(Number)], published: [], waiting: 0 })
    expect(await row()).toMatchObject({ status: 'failed' })
    expect((await row()).detail).toMatch(/Release via Changesets failed on promote\b/)
    expect(created()).toEqual([])
    expect(closed()).toEqual([])
    expect(await stageOf(askedFor)).toBe('released')
    expect((await lastEvent(askedFor))?.detail).toMatchObject({
      actor: 'human',
      mergeSha: 'promoted1',
      releaseError: expect.stringMatching(/Release via Changesets failed/),
    })
  })

  it('fails, naming the package, when the promotion changed a package changesets publishes and nothing was published', async () => {
    const askedFor = await waitingPublication()
    promotionOutsidePackages()
    repo().changes('promoted1^', 'promoted1').push(modified('packages/voice/src/index.ts'))

    const result = await pollPublications(deps(LATER))

    expect(result.failed).toHaveLength(1)
    expect(await row()).toMatchObject({ status: 'failed' })
    expect((await row()).detail).toMatch(/changes @getloopscale\/loopzero-plugin-voice/)
    expect(created()).toEqual([])
    expect((await lastEvent(askedFor))?.detail).toMatchObject({
      releaseError: expect.stringMatching(/@getloopscale\/loopzero-plugin-voice/),
    })
    expect((await pollPublications(deps(LATER))).failed).toEqual([])
  })
})

describe('a version branch the release workflow pushed without a pull request', () => {
  const LATER = new Date(STARTED.getTime() + 60 * 60_000)
  /** A promotion whose package changed: with nothing published, the publication would fail. */
  function promotionOfAPackage() {
    repo().compare('promoted1^', 'promoted1', [
      { path: 'packages/ui/src/index.ts', status: 'modified' },
    ])
    repo().files('promoted1', {
      'package.json': '{"name":"ui-repo","private":true}',
      '.changeset/config.json': '{"ignore":[]}',
      'packages/ui/package.json': '{"name":"@getloopscale/loopzero-ui"}',
    })
  }
  const pushed = (committedAt: Date, aheadBy = 1) => {
    repo().heads.set('changeset-release/main', 'version1')
    repo().ahead('main', 'changeset-release/main', aheadBy, committedAt)
  }
  const afterPromotion = new Date(STARTED.getTime() + 4 * 60_000)

  it('opens the Version Packages pull request from it, and the publication keeps waiting', async () => {
    await waitingPublication()
    promotionOfAPackage()
    pushed(afterPromotion)
    repo().holds('version1', ['promoted1'])
    // Version Packages #250 merged before this promotion: it belongs to the earlier release.
    versionPr({
      number: 250,
      state: 'closed',
      merged: true,
      mergedAt: new Date('2026-11-11T11:11:04Z'),
    })

    const result = await pollPublications(deps(LATER))

    expect(result).toMatchObject({ failed: [], published: [], waiting: 1, errors: [] })
    expect(branchesRead()).toEqual(['main...changeset-release/main'])
    expect(opened()).toEqual([
      expect.objectContaining({
        head: 'changeset-release/main',
        base: 'main',
        title: 'Version Packages',
        body: expect.stringContaining('promoted1'),
      }),
    ])
    expect(await row()).toMatchObject({ status: 'waiting', versionPullRequest: null })
    expect((await row()).detail).toMatch(
      /opened Version Packages #1975 from changeset-release\/main/,
    )
    expect(created()).toEqual([])
    expect(merges()).toEqual([])
  })

  it('opens it as soon as the branch is there, before the grace window ends', async () => {
    await waitingPublication()
    pushed(afterPromotion)
    repo().holds('version1', ['promoted1'])

    const result = await pollPublications(deps())

    expect(result.waiting).toBe(1)
    expect(opened()).toHaveLength(1)
  })

  it('ends the publication as before when there is no version branch and no pull request', async () => {
    await waitingPublication()
    promotionOfAPackage()

    const result = await pollPublications(deps(LATER))

    expect(result.failed).toHaveLength(1)
    expect(opened()).toEqual([])
    expect(await row()).toMatchObject({ status: 'failed' })
    expect((await row()).detail).toMatch(/changes @getloopscale\/loopzero-ui/)
  })

  it('opens it for a branch committed before the publication was recorded, since it holds the promoted commit', async () => {
    await waitingPublication()
    pushed(new Date(STARTED.getTime() - 60_000))
    repo().holds('version1', ['promoted1'])

    const result = await pollPublications(deps())

    expect(result.waiting).toBe(1)
    expect(opened()).toHaveLength(1)
  })

  it('ignores a version branch committed before the promotion that does not hold the promoted commit', async () => {
    await waitingPublication()
    promotionOfAPackage()
    pushed(new Date(STARTED.getTime() - 60_000))
    repo().holds('version1', ['older'])

    const result = await pollPublications(deps(LATER))

    expect(result.failed).toHaveLength(1)
    expect(branchesRead()).toEqual(['main...changeset-release/main'])
    expect(opened()).toEqual([])
    expect(await row()).toMatchObject({ status: 'failed' })
  })

  it('ignores a version branch the release branch already holds', async () => {
    await waitingPublication()
    promotionOfAPackage()
    pushed(afterPromotion, 0)

    const result = await pollPublications(deps(LATER))

    expect(result.failed).toHaveLength(1)
    expect(branchesRead()).toEqual(['main...changeset-release/main'])
    expect(opened()).toEqual([])
  })
})

describe('merging the back-merge after a changesets release', () => {
  const backMerge = (fields: Partial<OpenPullRequest> = {}): OpenPullRequest => ({
    number: 1738,
    url: 'https://github.com/getloopscale/loop-ui/pull/1738',
    headSha: 'main-head',
    headRef: 'main',
    headRepo: 'getloopscale/loop-ui',
    baseRef: 'workspace',
    draft: false,
    ...fields,
  })
  async function publishedRelease() {
    await getDb().insert(repository).values({ fullName: 'getloopscale/loop-ui', enabled: true })
    await waitingPublication()
    await getDb().update(publication).set({ status: 'published', versionPullRequest: 180 })
  }

  it('merges the open pull request from the release branch into the integration branch, with a merge commit pinned to its head', async () => {
    await publishedRelease()
    open(backMerge())
    const locks: boolean[] = []
    api.before('mergePullRequest', async () => {
      const probe = await getPool().query(
        "select pg_try_advisory_xact_lock(hashtext('integration:getloopscale/loop-ui')) as free",
      )
      locks.push(!probe.rows[0].free)
    })

    const result = await pollPublications(deps())

    expect(locks).toEqual([true])
    expect(asked()).toContain('main -> workspace')
    expect(merges()).toEqual([{ number: 1738, sha: 'main-head', merge: { method: 'merge' } }])
    expect(result.backMerged).toEqual(['getloopscale/loop-ui#1738'])
  })

  it('looks for it in the integration branch the owner chose', async () => {
    await publishedRelease()
    await getDb().update(repository).set({ baseBranch: 'next' })
    open(backMerge({ baseRef: 'next' }))

    await pollPublications(deps())

    expect(asked()).toContain('main -> next')
    expect(merges()).toEqual([{ number: 1738, sha: 'main-head', merge: { method: 'merge' } }])
  })

  it('leaves it open while its checks fail or run, and merges it on a later pass once they pass', async () => {
    await publishedRelease()
    repo().required.set('workspace', ['CI'])
    open(backMerge())
    const failing: CommitChecks = {
      checkRuns: [{ name: 'CI', status: 'completed', conclusion: 'failure' }],
      statuses: 'none',
    }
    const running: CommitChecks = {
      checkRuns: [{ name: 'CI', status: 'in_progress', conclusion: null }],
      statuses: 'none',
    }
    for (const seen of [failing, running, { checkRuns: [], statuses: 'none' } as CommitChecks]) {
      checks(seen)
      expect((await pollPublications(deps())).backMerged).toEqual([])
    }
    expect(merges()).toEqual([])

    checks(green)
    expect((await pollPublications(deps())).backMerged).toEqual(['getloopscale/loop-ui#1738'])
  })

  // getloopscale/loopzero-sdk#1248 waited from 04:31 on, as a Dependabot run had failed on the head of main and
  // workspace, which runs no CI, would never report anything else (2026-11-19).
  for (const [what, seen] of [
    [
      'a failed check',
      {
        checkRuns: [{ name: 'Dependabot', status: 'completed', conclusion: 'failure' }],
        statuses: 'none',
      },
    ],
    ['no check at all', { checkRuns: [], statuses: 'none' }],
  ] as [string, CommitChecks][]) {
    it(`merges it into an integration branch that requires no check, with ${what} on the released head`, async () => {
      await publishedRelease()
      open(backMerge())
      checks(seen)

      expect((await pollPublications(deps())).backMerged).toEqual(['getloopscale/loop-ui#1738'])
    })
  }

  it('merges it when the required checks of the integration branch pass and a check it does not require failed', async () => {
    await publishedRelease()
    repo().required.set('workspace', ['CI'])
    open(backMerge())
    checks({
      checkRuns: [
        { name: 'CI', status: 'completed', conclusion: 'success' },
        { name: 'Dependabot', status: 'completed', conclusion: 'failure' },
      ],
      statuses: 'none',
    })

    expect((await pollPublications(deps())).backMerged).toEqual(['getloopscale/loop-ui#1738'])
  })

  it('leaves it open while a required check of the integration branch fails', async () => {
    await publishedRelease()
    repo().required.set('workspace', ['CI'])
    open(backMerge())
    checks({
      checkRuns: [
        { name: 'CI', status: 'completed', conclusion: 'failure' },
        { name: 'Dependabot', status: 'completed', conclusion: 'success' },
      ],
      statuses: 'none',
    })

    expect((await pollPublications(deps())).backMerged).toEqual([])
    expect(merges()).toEqual([])
  })

  describe('that conflicts with the integration branch', () => {
    const findings = () =>
      getDb()
        .select()
        .from(finding)
        .where(eq(finding.key, 'stalled:back_merge:getloopscale/loop-ui'))

    it('records it as a finding the panel shows, once, and merges nothing', async () => {
      await publishedRelease()
      repo().pullRequest({ ...backMerge(), mergeableState: 'dirty' })

      const first = await pollPublications(deps())
      await pollPublications(deps())

      expect(merges()).toEqual([])
      expect(first.backMergeConflicts).toEqual(['getloopscale/loop-ui#1738'])
      const [found, ...more] = await findings()
      expect(more).toEqual([])
      expect(found).toMatchObject({
        kind: 'stalled',
        subject: 'back_merge',
        taskId: null,
        ref: 'https://github.com/getloopscale/loop-ui/pull/1738',
        resolvedAt: null,
      })
      expect(found.detail).toMatch(/#1738 from main into workspace conflicts with workspace/)
    })

    it('resolves the finding once the back-merge no longer conflicts, and merges it', async () => {
      await publishedRelease()
      repo().pullRequest({ ...backMerge(), mergeableState: 'dirty' })
      await pollPublications(deps())

      repo().pullRequest({ ...backMerge(), mergeableState: undefined })
      expect((await pollPublications(deps())).backMerged).toEqual(['getloopscale/loop-ui#1738'])

      const [found] = await findings()
      expect(found.resolvedAt).not.toBeNull()
    })
  })

  it('never merges a draft, a pull request from another head, or one from a fork', async () => {
    await publishedRelease()
    open(
      backMerge({ draft: true }),
      backMerge({ number: 7, headRef: 'factory/7' }),
      backMerge({ number: 8, headRepo: 'someone/ui' }),
    )

    const result = await pollPublications(deps())

    expect(merges()).toEqual([])
    expect(result.backMerged).toEqual([])
  })

  it('does not look in a repository that was disabled after its release', async () => {
    await publishedRelease()
    await getDb().update(repository).set({ enabled: false })
    open(backMerge())

    await pollPublications(deps())

    expect(asked()).not.toContain('main -> workspace')
    expect(merges()).toEqual([])
  })

  it('records why the back-merge could not be looked at, and goes on', async () => {
    await publishedRelease()
    api.fail(
      'openPullRequestsBetween',
      new Error('GitHub answered 502 listing pull requests of getloopscale/loop-ui'),
    )

    const result = await pollPublications(deps())

    expect(result.errors).toEqual([expect.stringMatching(/getloopscale\/loop-ui: .*502/)])
  })
})
