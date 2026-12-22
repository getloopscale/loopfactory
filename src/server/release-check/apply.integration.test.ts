import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { delivery, releaseCheckJourney, releaseCheckRound, ingress, task } from '../db/schema'

import { releaseCheckPass } from './apply'
import { ROUND_LIMIT_MS } from './decide'
import { JOURNEYS } from './journeys'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table release_check_finding, release_check_journey, release_check_round, delivery, stage_event, task, ingress restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

const REPO = 'o/factory'
const STAGING = { mode: 'trial' as const, stagingUrl: 'https://staging.example' }
let seq = 0

/** A released task of `repository`, with a delivery of `kind` for `tag` at `minute` past noon. */
async function delivered(
  tag: string,
  minute: number,
  over: { repository?: string; kind?: 'release' | 'prerelease' } = {},
) {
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
      repository: over.repository ?? REPO,
      issueNumber: seq,
      issueTitle: 't',
      stage: 'released',
    })
    .returning({ id: task.id })
  await getDb()
    .insert(delivery)
    .values({
      taskId: t.id,
      kind: over.kind ?? 'release',
      tag,
      url: `https://example/${tag}`,
      sha: `sha-${tag}`,
      actor: 'factory',
      at: new Date(Date.UTC(2026, 10, 29, 12, minute)),
    })
}

const rounds = () => getDb().select().from(releaseCheckRound).orderBy(releaseCheckRound.id)

describe('a release check pass', () => {
  it('opens one round for the newest release, with every journey planned and its oracle copied', async () => {
    await delivered('v1.0.0', 1)
    await delivered('v1.1.0', 5)

    const result = await releaseCheckPass(getDb(), REPO, STAGING)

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

    await releaseCheckPass(getDb(), REPO, STAGING)

    expect((await rounds()).map((r) => r.tag)).toEqual(['v1.1.0'])
  })

  it('opens nothing more while the round runs, even for a newer release', async () => {
    await delivered('v1.1.0', 5)
    await releaseCheckPass(getDb(), REPO, STAGING)
    await delivered('v1.2.0', 9)

    expect(await releaseCheckPass(getDb(), REPO, STAGING)).toEqual({
      started: null,
      reason: 'round_running',
    })
    expect(await rounds()).toHaveLength(1)
  })

  it('opens the next round once the earlier one ended, naming what was released meanwhile', async () => {
    await delivered('v1.1.0', 5)
    await releaseCheckPass(getDb(), REPO, STAGING)
    await getDb().update(releaseCheckRound).set({ state: 'passed', endedAt: new Date() })
    await delivered('v1.2.0', 9)
    await delivered('v1.3.0', 12)

    const result = await releaseCheckPass(getDb(), REPO, { ...STAGING, mode: 'auto' })

    expect(result).toMatchObject({ started: { tag: 'v1.3.0', skipped: ['v1.2.0'] } })
    expect((await rounds()).map((r) => [r.tag, r.mode])).toEqual([
      ['v1.1.0', 'trial'],
      ['v1.3.0', 'auto'],
    ])
  })

  it('ends a round past its limit as incomplete, and opens the next release in the same pass', async () => {
    await delivered('v1.1.0', 5)
    await releaseCheckPass(getDb(), REPO, STAGING)
    await delivered('v1.2.0', 9)
    const [{ startedAt }] = await rounds()
    const late = new Date(startedAt.getTime() + ROUND_LIMIT_MS + 1000)

    const result = await releaseCheckPass(getDb(), REPO, { ...STAGING, now: late })

    expect(result).toMatchObject({ started: { tag: 'v1.2.0' } })
    expect((await rounds()).map((r) => [r.tag, r.state])).toEqual([
      ['v1.1.0', 'incomplete'],
      ['v1.2.0', 'running'],
    ])
  })

  it('never tests a release twice', async () => {
    await delivered('v1.1.0', 5)
    await releaseCheckPass(getDb(), REPO, STAGING)
    await getDb().update(releaseCheckRound).set({ state: 'found', endedAt: new Date() })

    expect(await releaseCheckPass(getDb(), REPO, STAGING)).toEqual({
      started: null,
      reason: 'tested',
    })
  })

  it.each([
    ['a pre-release', { kind: 'prerelease' as const }, 'no_release'],
    ['a release of another repository', { repository: 'o/other' }, 'no_release'],
  ])('opens nothing for %s', async (_name, over, reason) => {
    await delivered('v9.0.0', 5, over)

    expect(await releaseCheckPass(getDb(), REPO, STAGING)).toEqual({ started: null, reason })
    expect(await rounds()).toEqual([])
  })

  it('opens nothing without a staging, or when off', async () => {
    await delivered('v1.1.0', 5)

    expect(await releaseCheckPass(getDb(), REPO, { mode: 'trial', stagingUrl: undefined })).toEqual(
      {
        started: null,
        reason: 'no_staging',
      },
    )
    expect(await releaseCheckPass(getDb(), REPO, { ...STAGING, mode: 'off' })).toEqual({
      started: null,
      reason: 'off',
    })
    expect(await rounds()).toEqual([])
  })

  it('lets only one of two passes at once open the round', async () => {
    await delivered('v1.1.0', 5)

    const results = await Promise.all([
      releaseCheckPass(getDb(), REPO, STAGING),
      releaseCheckPass(getDb(), REPO, STAGING),
    ])

    expect(results.filter((r) => r.started)).toHaveLength(1)
    expect(await rounds()).toHaveLength(1)
  })
})
