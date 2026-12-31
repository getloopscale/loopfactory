import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  delivery,
  releaseCheckJourney,
  releaseCheckRound,
  ingress,
  setting,
  task,
} from '../db/schema'
import { endPause, pauseOnRefusal } from '../factory/provider-pause-store'

import { releaseCheckPass, stopForQuota } from './apply'
import { ROUND_LIMIT_MS } from './decide'
import { QUOTA_PAUSE_KEY, type ReleaseSource } from './facts'
import { JOURNEYS } from './journeys'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await endPause(getDb())
  await getDb().delete(setting).where(eq(setting.key, QUOTA_PAUSE_KEY))
  await getPool().query(
    'truncate table release_check_finding, release_check_journey, release_check_round, delivery, stage_event, task, ingress restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

const REPO = 'o/factory'
const STAGING = { mode: 'trial' as const, stagingUrl: 'https://staging.example' }
let seq = 0

type Published = { repository: string; tag: string; at: Date; sha: string; prerelease: boolean }
/** The releases GitHub holds, and whether a read of them fails. */
let published: Published[] = []
let failing: 'releases' | 'commit' | undefined
const commitReads: string[] = []

/** GitHub as `releasesSince` answers it: the full releases of a repository, newest first. */
const source: ReleaseSource = {
  releases: async (repository) => {
    if (failing === 'releases') throw new Error('GitHub answered 502 listing the releases')
    return published
      .filter((r) => r.repository === repository && !r.prerelease)
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .map((r) => ({ tag: r.tag, publishedAt: r.at }))
  },
  commitOf: async (repository, tag) => {
    commitReads.push(tag)
    if (failing === 'commit') throw new Error(`GitHub answered 502 reading the commit of ${tag}`)
    const found = published.find((r) => r.repository === repository && r.tag === tag)
    if (!found) throw new Error(`no tag ${tag}`)
    return found.sha
  },
}

beforeEach(() => {
  published = []
  failing = undefined
  commitReads.length = 0
})

const pass = (env: Parameters<typeof releaseCheckPass>[3] = STAGING) =>
  releaseCheckPass(getDb(), source, REPO, env)

/** A release GitHub published for `tag` at `minute` past noon, whoever made it. */
function released(
  tag: string,
  minute: number,
  over: { repository?: string; prerelease?: boolean } = {},
) {
  published.push({
    repository: over.repository ?? REPO,
    tag,
    at: new Date(Date.UTC(2026, 10, 29, 12, minute)),
    sha: `sha-${tag}`,
    prerelease: over.prerelease ?? false,
  })
}

/** A released task of the repository, with a delivery of `kind` for `tag`: the release is on GitHub too. */
async function delivered(tag: string, minute: number) {
  if (!published.some((r) => r.tag === tag)) released(tag, minute)
  seq += 1
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: `d-${seq}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await getDb()
    .insert(task)
    .values({
      ingressId: i.id,
      repository: REPO,
      issueNumber: seq,
      issueTitle: 't',
      stage: 'released',
    })
    .returning({ id: task.id })
  await getDb()
    .insert(delivery)
    .values({
      taskId: t.id,
      kind: 'release',
      tag,
      url: `https://example/${tag}`,
      sha: `sha-${tag}`,
      actor: 'factory',
      at: new Date(Date.UTC(2026, 10, 29, 12, minute)),
    })
}

const rounds = () => getDb().select().from(releaseCheckRound).orderBy(releaseCheckRound.id)

describe('a release check pass', () => {
  it('records only one blocked round when two paused passes both decided to start', async () => {
    released('v1.1.0', 5)
    const reason = '403: team is blocked: credit_exhausted'
    await pauseOnRefusal(getDb(), reason)
    try {
      // Both passes must finish reading round history before either can insert.
      let resume!: () => void
      const ready = new Promise<void>((resolve) => {
        resume = resolve
      })
      const concurrent: ReleaseSource = {
        ...source,
        async commitOf(repository, tag) {
          const sha = await source.commitOf(repository, tag)
          if (commitReads.length === 2) resume()
          await ready
          return sha
        },
      }
      const run = () => releaseCheckPass(getDb(), concurrent, REPO, STAGING)
      const results = await Promise.all([run(), run()])
      expect(results.map((result) => result.started)).toEqual([null, null])
      expect(await rounds()).toMatchObject([{ tag: 'v1.1.0', state: 'blocked', reason }])
    } finally {
      await endPause(getDb())
    }
  })

  it('discards an earlier start decision if another pass recorded a block during the commit lookup', async () => {
    released('v1.1.0', 5)
    const reason = '403: team is blocked: spend_limit'
    const delayed: ReleaseSource = {
      ...source,
      async commitOf(repository, tag) {
        await pauseOnRefusal(getDb(), reason)
        expect(await pass()).toEqual({ started: null, reason: 'provider_paused' })
        return source.commitOf(repository, tag)
      },
    }
    try {
      expect((await releaseCheckPass(getDb(), delayed, REPO, STAGING)).started).toBeNull()
      expect(await rounds()).toMatchObject([{ tag: 'v1.1.0', state: 'blocked', reason }])
    } finally {
      await endPause(getDb())
    }
  })

  it('records one blocked attempt during a pause and retries the newest tag once after recovery', async () => {
    released('v1.0.0', 1)
    released('v1.1.0', 5)
    const reason = '403: team is blocked: credit_exhausted'
    await pauseOnRefusal(getDb(), reason)
    try {
      expect(await pass()).toEqual({ started: null, reason: 'provider_paused' })
      expect(await pass()).toEqual({ started: null, reason: 'provider_paused' })
      expect(await rounds()).toMatchObject([
        { tag: 'v1.1.0', state: 'blocked', reason, endedAt: expect.any(Date) },
      ])
    } finally {
      await endPause(getDb())
    }
    const results = await Promise.all([pass(), pass()])
    expect(results.filter((r) => r.started)).toHaveLength(1)
    expect(await rounds()).toMatchObject([
      { tag: 'v1.1.0', state: 'blocked', reason },
      { tag: 'v1.1.0', state: 'running', reason: null, skippedTags: ['v1.0.0'] },
    ])
  })

  it('opens the tag a quota stopped again only once the quota is back (#1558)', async () => {
    released('v1.1.0', 5)
    const now = new Date()
    const started = await pass({ ...STAGING, now })
    if (!started.started) throw new Error('no round started')
    const until = new Date(now.getTime() + 60 * 60_000)
    await stopForQuota(getDb(), started.started, { message: 'weekly limit', until }, now)

    expect(await pass({ ...STAGING, now })).toEqual({ started: null, reason: 'quota_paused' })
    expect(await rounds()).toMatchObject([{ tag: 'v1.1.0', state: 'blocked' }])

    const again = await pass({ ...STAGING, now: until })
    expect(again.started).toMatchObject({ tag: 'v1.1.0' })
    expect(await rounds()).toMatchObject([
      { tag: 'v1.1.0', state: 'blocked' },
      { tag: 'v1.1.0', state: 'running' },
    ])
  })

  it('opens one round for the newest release, with every journey planned and its oracle copied', async () => {
    await delivered('v1.0.0', 1)
    await delivered('v1.1.0', 5)

    const result = await pass()

    expect(result).toEqual({ started: { id: 1, tag: 'v1.1.0', skipped: ['v1.0.0'] } })
    expect(await rounds()).toMatchObject([
      {
        repository: REPO,
        tag: 'v1.1.0',
        sha: 'sha-v1.1.0',
        mode: 'trial',
        state: 'running',
        skippedTags: ['v1.0.0'],
      },
    ])
    const journeys = await getDb()
      .select()
      .from(releaseCheckJourney)
      .orderBy(releaseCheckJourney.id)
    expect(journeys.map((j) => [j.journey, j.state, j.oracle])).toEqual(
      JOURNEYS.map((j) => [j.key, 'planned', j.oracle]),
    )
  })

  it('opens one round for a release that shipped several tasks', async () => {
    await delivered('v1.1.0', 5)
    await delivered('v1.1.0', 6)

    await pass()

    expect((await rounds()).map((r) => r.tag)).toEqual(['v1.1.0'])
  })

  it('opens nothing more while the round runs, even for a newer release', async () => {
    await delivered('v1.1.0', 5)
    await pass()
    await delivered('v1.2.0', 9)

    expect(await pass()).toEqual({
      started: null,
      reason: 'round_running',
    })
    expect(await rounds()).toHaveLength(1)
  })

  it('opens the next round once the earlier one ended, naming what was released meanwhile', async () => {
    await delivered('v1.1.0', 5)
    await pass()
    await getDb().update(releaseCheckRound).set({ state: 'passed', endedAt: new Date() })
    await delivered('v1.2.0', 9)
    await delivered('v1.3.0', 12)

    const result = await pass({ ...STAGING, mode: 'auto' })

    expect(result).toMatchObject({ started: { tag: 'v1.3.0', skipped: ['v1.2.0'] } })
    expect((await rounds()).map((r) => [r.tag, r.mode])).toEqual([
      ['v1.1.0', 'trial'],
      ['v1.3.0', 'auto'],
    ])
  })

  it('ends a round past its limit as incomplete, and opens the next release in the same pass', async () => {
    await delivered('v1.1.0', 5)
    await pass()
    await delivered('v1.2.0', 9)
    const [{ startedAt }] = await rounds()
    const late = new Date(startedAt.getTime() + ROUND_LIMIT_MS + 1000)

    const result = await pass({ ...STAGING, now: late })

    expect(result).toMatchObject({ started: { tag: 'v1.2.0' } })
    expect((await rounds())[0]).toMatchObject({
      reason: 'The round exceeded its six-hour time limit.',
      endedAt: late,
    })
    expect((await rounds()).map((r) => [r.tag, r.state])).toEqual([
      ['v1.1.0', 'incomplete'],
      ['v1.2.0', 'running'],
    ])
  })

  it('closes what a round it ends as incomplete started on the test repositories (#1927)', async () => {
    await delivered('v1.1.0', 5)
    await pass()
    const [{ startedAt }] = await rounds()
    const late = new Date(startedAt.getTime() + ROUND_LIMIT_MS + 1000)
    const closed: string[] = []
    const reads: string[] = []
    const issue = (number: number, labels: string[], at: Date, state: 'open' | 'closed') => ({
      number,
      labels,
      state,
      createdAt: at,
    })
    const during = new Date(startedAt.getTime() + 60_000)

    await pass({
      ...STAGING,
      now: late,
      cleanup: {
        now: () => late,
        repositories: ['o/playground'],
        testIssuesSince: async (repository, since) => {
          reads.push(`${repository}@${since.toISOString()}`)
          return [
            issue(7, ['factory'], during, 'open'),
            issue(8, ['factory'], during, 'closed'),
            issue(9, ['factory', 'release-check', 'bug'], during, 'open'),
            issue(10, ['factory'], new Date(startedAt.getTime() - 60_000), 'open'),
          ]
        },
        closeIssue: async (repository, number) => {
          closed.push(`${repository}#${number}`)
        },
      },
    })

    expect((await rounds())[0].state).toBe('incomplete')
    expect(reads).toEqual([`o/playground@${startedAt.toISOString()}`])
    expect(closed).toEqual(['o/playground#7'])
  })

  it('closes nothing when no round ended in the pass', async () => {
    await delivered('v1.1.0', 5)
    await pass()
    const calls: string[] = []

    await pass({
      ...STAGING,
      cleanup: {
        repositories: ['o/playground'],
        testIssuesSince: async (repository) => {
          calls.push(`read ${repository}`)
          return []
        },
        closeIssue: async (repository, number) => {
          calls.push(`close ${repository}#${number}`)
        },
      },
    })

    expect(calls).toEqual([])
  })

  it.each(['found', 'passed', 'incomplete'] as const)('never retries a %s round', async (state) => {
    await delivered('v1.1.0', 5)
    await pass()
    await getDb().update(releaseCheckRound).set({ state, endedAt: new Date() })

    expect(await pass()).toEqual({
      started: null,
      reason: 'tested',
    })
  })

  it.each([
    ['a pre-release', { prerelease: true }, 'no_release'],
    ['a release of another repository', { repository: 'o/other' }, 'no_release'],
  ])('opens nothing for %s', async (_name, over, reason) => {
    released('v9.0.0', 5, over)

    expect(await pass()).toEqual({ started: null, reason })
    expect(await rounds()).toEqual([])
  })

  it('opens nothing without a staging, or when off', async () => {
    await delivered('v1.1.0', 5)

    expect(await pass({ mode: 'trial', stagingUrl: undefined })).toEqual({
      started: null,
      reason: 'no_staging',
    })
    expect(await pass({ ...STAGING, mode: 'off' })).toEqual({
      started: null,
      reason: 'off',
    })
    expect(await rounds()).toEqual([])
  })

  it('lets only one of two passes at once open the round', async () => {
    await delivered('v1.1.0', 5)

    const results = await Promise.all([pass(), pass()])

    expect(results.filter((r) => r.started)).toHaveLength(1)
    expect(await rounds()).toHaveLength(1)
  })

  it('opens a round for a release no task delivered, with its tag and commit (#1190)', async () => {
    await delivered('v0.25.7', 1)
    await pass()
    await getDb().update(releaseCheckRound).set({ state: 'passed', endedAt: new Date() })
    released('v0.26.0', 9)

    const result = await pass()

    expect(result).toMatchObject({ started: { tag: 'v0.26.0', skipped: [] } })
    expect((await rounds()).map((r) => [r.tag, r.sha])).toEqual([
      ['v0.25.7', 'sha-v0.25.7'],
      ['v0.26.0', 'sha-v0.26.0'],
    ])
  })

  it('names the releases no task delivered among those skipped', async () => {
    await delivered('v1.1.0', 5)
    await pass()
    await getDb().update(releaseCheckRound).set({ state: 'passed', endedAt: new Date() })
    released('v1.2.0', 9)
    await delivered('v1.3.0', 10)
    released('v1.4.0', 12)

    expect(await pass()).toMatchObject({
      started: { tag: 'v1.4.0', skipped: ['v1.3.0', 'v1.2.0'] },
    })
  })

  it('opens no round for a pre/ tag newer than the newest release', async () => {
    released('v1.1.0', 5)
    released('pre/12-abcdef1', 9)

    expect(await pass()).toMatchObject({ started: { tag: 'v1.1.0', skipped: [] } })
    expect((await rounds()).map((r) => r.tag)).toEqual(['v1.1.0'])
    expect(commitReads).toEqual(['v1.1.0'])
  })

  it.each([['releases' as const], ['commit' as const]])(
    'opens nothing when GitHub does not answer the %s read',
    async (read) => {
      released('v1.1.0', 5)
      failing = read

      await expect(pass()).rejects.toThrow(/502/)
      expect(await rounds()).toEqual([])
    },
  )

  it('reads nothing on GitHub when off', async () => {
    failing = 'releases'

    expect(await pass({ ...STAGING, mode: 'off' })).toEqual({ started: null, reason: 'off' })
  })
})
