import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, pullRequestCi, repository, task } from '../db/schema'
import type { GithubApp } from '../github/app'
import { FakeGithub } from '../../test/fake-github'

import { refreshPullRequestCi, TOKEN_COOLDOWN_MS } from './pull-request-ci'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

const PR_URL = 'https://github.com/paulo/app/pull/12'
let api = new FakeGithub()
const repo = () => api.repo('paulo/app')
const github = {
  installationToken: async () => ({ token: 't', expiresAt: new Date() }),
} as unknown as GithubApp

const pull = (headSha: string, over: { state?: 'open' | 'closed'; merged?: boolean } = {}) =>
  repo().pullRequest({
    number: 12,
    url: PR_URL,
    headRef: 'factory/7',
    baseRef: 'workspace',
    headSha,
    autoMerge: false,
    mergeableState: 'blocked',
    ...over,
  })

let issues = 0
async function seed(stage: string = 'done', repo = 'paulo/app', url = PR_URL) {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `d-${Math.random()}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: repo,
      issueNumber: 7 + ++issues,
      issueTitle: 'Add truncate',
      stage: stage as never,
      headSha: 'aaa',
      pullRequestUrl: url,
    })
    .returning({ id: task.id })
  return t.id
}

/** Seeds many tasks in two statements: one insert each would take most of a test's time on a busy server. */
async function seedMany(n: number, stage: string, repo: string, url: (k: number) => string) {
  const db = getDb()
  const rows = await db
    .insert(ingress)
    .values(
      Array.from({ length: n }, () => ({
        deliveryId: `d-${Math.random()}`,
        event: 'issues',
        payload: {},
        outcome: 'task_created' as const,
        code: 'issue_labeled',
        reason: 'r',
      })),
    )
    .returning({ id: ingress.id })
  await db.insert(task).values(
    rows.map((i, k) => ({
      ingressId: i.id,
      repository: repo,
      issueNumber: 7 + ++issues,
      issueTitle: 'Add truncate',
      stage: stage as never,
      headSha: 'aaa',
      pullRequestUrl: url(k + 1),
    })),
  )
}

const stored = async (id: number) =>
  (await getDb().select().from(pullRequestCi).where(eq(pullRequestCi.taskId, id)))[0]
const refresh = (now: Date = new Date(), app: GithubApp = github) =>
  refreshPullRequestCi({ db: getDb(), github: app, api, now: () => now })

beforeEach(async () => {
  await getPool().query(
    'truncate table pull_request_ci, pull_request_ci_attempt, pull_request_ci_cooldown, stage_event, task, ingress, repository restart identity cascade',
  )
  await getDb()
    .insert(repository)
    .values([
      { fullName: 'paulo/app', enabled: true },
      { fullName: 'paulo/gone', enabled: true },
      { fullName: 'paulo/off', enabled: false },
    ])
  api = new FakeGithub()
})

describe('refreshPullRequestCi', () => {
  it('stores the checks of the pull request head and replaces them when the head moves', async () => {
    const id = await seed()
    pull('aaa')
    repo().checkRun('aaa', { name: 'check', url: 'https://github.com/runs/1' })
    repo().report('aaa', { name: 'mutation', state: 'pending' })
    await refresh(new Date('2026-11-27T10:00:00Z'))
    expect((await stored(id)).headSha).toBe('aaa')
    expect((await stored(id)).checks).toEqual([
      { name: 'check', state: 'passed', url: 'https://github.com/runs/1' },
      { name: 'mutation', state: 'running', url: null },
    ])

    pull('bbb')
    await refresh(new Date('2026-11-27T10:02:00Z'))
    expect(await stored(id)).toMatchObject({ headSha: 'bbb', checks: [] })
  })

  it('never lets a read that began earlier replace a later one', async () => {
    const id = await seed()
    pull('aaa')
    await refresh(new Date('2026-11-27T10:05:00Z'))
    pull('bbb')
    await refresh(new Date('2026-11-27T10:00:00Z'))
    expect((await stored(id)).headSha).toBe('aaa')
  })

  it('stops reading a pull request once it is merged, and keeps the last read when GitHub fails', async () => {
    const id = await seed()
    pull('aaa', { state: 'closed', merged: true })
    await refresh()
    expect((await stored(id)).pullState).toBe('merged')
    const calls = api.callsTo('readPullRequest').length
    await refresh()
    expect(api.callsTo('readPullRequest').length).toBe(calls)

    const other = await seed()
    api.repo('paulo/app').pulls.length = 0
    const result = await refresh()
    expect(result.errors).toHaveLength(1)
    expect(await stored(other)).toBeUndefined()
  })

  it('reaches a readable task behind 41 whose read fails within two passes', async () => {
    await seedMany(41, 'done', 'paulo/app', (n) => `https://github.com/paulo/app/pull/${100 + n}`)
    const id = await seed()
    pull('aaa')
    const first = await refresh(new Date('2026-12-15T10:00:00Z'))
    expect(first.read).toBe(0)
    await refresh(new Date('2026-12-15T10:02:00Z'))
    expect((await stored(id)).headSha).toBe('aaa')
  })

  it('never reads a task of a disabled or unknown repository', async () => {
    await seed('done', 'paulo/off')
    await seed('done', 'stranger/app')
    const asked: string[] = []
    const app = {
      installationToken: async (name: string) => {
        asked.push(name)
        return { token: 't', expiresAt: new Date() }
      },
    } as unknown as GithubApp
    expect(await refresh(new Date(), app)).toEqual({ read: 0, errors: [] })
    expect(asked).toEqual([])
  })

  it('asks a repository whose token was refused once a pass, then not until its cooldown ends', async () => {
    await seed('done', 'paulo/gone')
    await seed('done', 'paulo/gone')
    const asked: string[] = []
    const app = {
      installationToken: async (name: string) => {
        asked.push(name)
        throw new Error(`the GitHub App is not installed on ${name}`)
      },
    } as unknown as GithubApp
    const start = Date.parse('2026-12-15T10:00:00Z')
    await refresh(new Date(start), app)
    expect(asked).toEqual(['paulo/gone'])
    await refresh(new Date(start + TOKEN_COOLDOWN_MS - 1), app)
    expect(asked).toEqual(['paulo/gone'])
    await refresh(new Date(start + TOKEN_COOLDOWN_MS), app)
    expect(asked).toEqual(['paulo/gone', 'paulo/gone'])
  })
})
