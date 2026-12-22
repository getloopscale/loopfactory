import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { delivery, dogfoodRound, ingress, selfDeploy, task } from '../db/schema'
import { health } from '../panel/queries'

import { selfDeployPass } from './apply'
import { decideSelfDeploy } from './decide'
import { newestReleaseQuery, supersededBy } from './deploy'
import { selfDeployFacts, selfDeployStore, type Git } from './facts'

const REPO = 'o/factory'
const SERVED = 'a'.repeat(40)
const V1 = 'b'.repeat(40)
const V2 = 'c'.repeat(40)

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    `truncate table self_deploy, delivery, dogfood_round, agent_run, task, ingress restart identity cascade`,
  )
})
afterAll(() => getStorageManager().dispose())

async function seedTask(n: number, stage: (typeof task.$inferInsert)['stage'] = 'done') {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `self-deploy-${n}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({ ingressId: i!.id, repository: REPO, issueNumber: n, issueTitle: 'x', stage })
    .returning({ id: task.id })
  return t!.id
}

async function release(taskId: number, tag: string, sha: string, at: Date) {
  await getDb()
    .insert(delivery)
    .values({ taskId, kind: 'release', tag, sha, url: `u/${tag}`, actor: 'factory', at })
}

const ancestorGit: Git = async () => ({ code: 0, stdout: '' })
const readFacts = () =>
  selfDeployFacts(getDb(), REPO, { served: SERVED, git: ancestorGit, remote: 'origin' })

describe('self-deploy on Postgres (#1188)', () => {
  it('reads the releases newest first with their rounds, the busy tasks and the attempts', async () => {
    const done = await seedTask(1)
    await seedTask(2, 'review')
    await release(done, 'v1', V1, new Date('2026-12-20T10:00:00Z'))
    await release(done, 'v2', V2, new Date('2026-12-21T10:00:00Z'))
    await getDb()
      .insert(dogfoodRound)
      .values([
        { repository: REPO, tag: 'v1', sha: V1, mode: 'auto', state: 'passed' },
        { repository: REPO, tag: 'v2', sha: V2, mode: 'auto', state: 'found' },
      ])
    const facts = await readFacts()
    expect(facts.releases).toEqual([
      { tag: 'v2', sha: V2, round: 'found' },
      { tag: 'v1', sha: V1, round: 'passed' },
    ])
    // v2 is the newest and did not pass, so git is not asked about either.
    expect(facts.servedIsAncestorOf).toEqual({})
    expect(facts.busy).toEqual([{ taskId: expect.any(Number), stage: 'review' }])
    expect(facts.attempted).toEqual({})
    expect(facts.inFlight).toBeNull()
  })

  it('gives the unit the same newest release, commit and round the cron decided over', async () => {
    const done = await seedTask(1)
    await release(done, 'v1', V1, new Date('2026-12-20T10:00:00Z'))
    await release(done, 'v2', V2, new Date('2026-12-21T10:00:00Z'))
    // A later delivery of v1 does not make it newer: a release counts from its first delivery.
    await release(done, 'v1', V1, new Date('2026-12-22T10:00:00Z'))
    await getDb().insert(dogfoodRound).values({
      repository: REPO,
      tag: 'v2',
      sha: V2,
      mode: 'auto',
      state: 'passed',
    })
    const { rows } = await getPool().query({ text: newestReleaseQuery(REPO), rowMode: 'array' })
    const [newest] = (await readFacts()).releases
    expect(rows).toEqual([[newest!.tag, newest!.sha, newest!.round, V2]])
    expect(rows).toEqual([['v2', V2, 'passed', V2]])
  })

  it('keeps a release delivered again late behind the newer one, past any number of deliveries between', async () => {
    const done = await seedTask(1)
    await release(done, 'v1', V1, new Date('2026-12-01T00:00:00Z'))
    await release(done, 'v2', V2, new Date('2026-12-02T00:00:00Z'))
    // 250 later deliveries of v1, more than a read limited before grouping would keep.
    await getDb()
      .insert(delivery)
      .values(
        Array.from({ length: 250 }, (_, i) => ({
          taskId: done,
          kind: 'release' as const,
          tag: 'v1',
          sha: V1,
          url: `u/v1/${i}`,
          actor: 'factory',
          at: new Date(Date.UTC(2026, 11, 3, 0, i)),
        })),
      )
    expect((await readFacts()).releases.map((r) => r.tag)).toEqual(['v2', 'v1'])
    const { rows } = await getPool().query({ text: newestReleaseQuery(REPO), rowMode: 'array' })
    expect(rows).toEqual([['v2', V2, '', '']])
  })

  it('never takes a passed round of the same tag on another commit for the release delivered', async () => {
    const done = await seedTask(1)
    await release(done, 'v2', V2, new Date('2026-12-21T10:00:00Z'))
    // The round of v2 tested V1: the delivery of v2 is V2, so that round says nothing about it.
    await getDb()
      .insert(dogfoodRound)
      .values({ repository: REPO, tag: 'v2', sha: V1, mode: 'auto', state: 'passed' })
    const facts = await readFacts()
    expect(facts.releases).toEqual([{ tag: 'v2', sha: V2, round: null, roundSha: V1 }])
    const decision = decideSelfDeploy(facts)
    expect(decision).toMatchObject({ kind: 'hold', code: 'not_passed', sha: V2 })
    expect(decision.reason).toMatch(/its dogfood round tested b+, not c+, the commit it delivered/)
    const { rows } = await getPool().query({ text: newestReleaseQuery(REPO), rowMode: 'array' })
    expect(
      supersededBy(rows.map((r: string[]) => r.join('|')).join('\n'), {
        tag: 'v2',
        sha: V2,
      }),
    ).toMatch(/round of v2 is gone, not passed/)
  })

  it('in trial records a passed release once and launches nothing; the health page lists it', async () => {
    const done = await seedTask(1)
    await release(done, 'v1', V1, new Date('2026-12-20T10:00:00Z'))
    await getDb()
      .insert(dogfoodRound)
      .values({ repository: REPO, tag: 'v1', sha: V1, mode: 'auto', state: 'passed' })
    const launched: unknown[] = []
    const deps = {
      store: selfDeployStore(getDb()),
      readFacts,
      readResult: () => undefined,
      unitRunning: async () => false,
      launch: async (plan: unknown) => {
        launched.push(plan)
      },
      planFor: () => {
        throw new Error('trial plans nothing')
      },
    }
    await selfDeployPass('trial', deps)
    await selfDeployPass('trial', deps)
    expect(launched).toEqual([])
    const rows = await getDb().select().from(selfDeploy)
    expect(rows).toEqual([
      expect.objectContaining({ tag: 'v1', sha: V1, beforeSha: SERVED, outcome: 'trial' }),
    ])
    expect((await health(getDb())).selfDeploy).toEqual([
      expect.objectContaining({ tag: 'v1', outcome: 'trial', mode: 'trial', beforeSha: SERVED }),
    ])
  })

  it('lists each state the newest release went through on the health page, newest first', async () => {
    const done = await seedTask(1)
    await release(done, 'v1', V1, new Date('2026-12-20T10:00:00Z'))
    const deps = {
      store: selfDeployStore(getDb()),
      readFacts,
      readResult: () => undefined,
      unitRunning: async () => false,
      launch: async () => {},
      planFor: () => {
        throw new Error('nothing is deployed')
      },
    }
    await selfDeployPass('auto', deps)
    await getDb()
      .insert(dogfoodRound)
      .values({ repository: REPO, tag: 'v1', sha: V1, mode: 'auto', state: 'running' })
    await selfDeployPass('auto', deps)
    await selfDeployPass('auto', deps)
    await getDb().update(dogfoodRound).set({ state: 'found' })
    await selfDeployPass('auto', deps)
    const held = (reason: string) => ({
      tag: 'v1',
      sha: V1,
      beforeSha: SERVED,
      afterSha: null,
      outcome: 'held',
      reason,
    })
    expect((await health(getDb())).selfDeploy).toEqual([
      expect.objectContaining(held('v1 is not deployed: its dogfood round found problems')),
      expect.objectContaining(held('v1 is not deployed: its dogfood round is still running')),
      expect.objectContaining(held('v1 is not deployed: it has no dogfood round')),
    ])
  })

  it("does not count a deferred attempt as the tag's, so the tag is tried again", async () => {
    const store = selfDeployStore(getDb())
    const row = { tag: 'v1', sha: V1, beforeSha: SERVED, mode: 'auto' as const, code: null }
    const id = await store.insert({ ...row, outcome: 'started', reason: 'go' })
    await store.end(id!, { outcome: 'deferred', after: SERVED, reason: 'busy' }, new Date())
    expect((await readFacts()).attempted).toEqual({})
    expect(await store.insert({ ...row, outcome: 'started', reason: 'again' })).toBeDefined()
  })

  it('keeps one attempt per tag and ends it with the result of its unit', async () => {
    const store = selfDeployStore(getDb())
    const row = { tag: 'v1', sha: V1, beforeSha: SERVED, mode: 'auto' as const, code: null }
    const id = await store.insert({ ...row, outcome: 'started', reason: 'go' })
    expect(id).toBeDefined()
    expect(await store.insert({ ...row, outcome: 'started', reason: 'again' })).toBeUndefined()
    expect((await readFacts()).inFlight).toEqual({ tag: 'v1' })
    await store.end(id!, { outcome: 'rolled_back', after: SERVED, reason: 'health' }, new Date())
    expect(await store.started()).toEqual([])
    expect((await readFacts()).attempted).toEqual({ v1: 'rolled_back' })
    expect(await store.insert({ ...row, outcome: 'started', reason: 'third' })).toBeUndefined()
  })
})
