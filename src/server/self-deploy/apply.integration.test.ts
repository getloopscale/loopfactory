import { asc } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, releaseCheckRound, selfDeployAttempt, task } from '../db/schema'

import { selfDeployPass, type PassDeps } from './apply'
import type { DeploySource } from './facts'
import { PENDING_LIMIT_MS, resultPath, type ResultRead } from './results'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table self_deploy_attempt, release_check_finding, release_check_journey, release_check_round, stage_event, task, ingress restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

const REPO = 'o/factory'
const SERVED = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const STATE = '/state'
const NOW = new Date('2026-12-22T12:00:00Z')

const source: DeploySource = {
  releases: async () => [{ tag: 'v0.31.0', publishedAt: new Date('2026-12-22T09:00:00Z') }],
  commitOf: async () => TARGET,
  contains: async () => false,
}

const round = (state: 'running' | 'passed' | 'found' | 'incomplete') =>
  getDb()
    .insert(releaseCheckRound)
    .values({ repository: REPO, tag: 'v0.31.0', sha: TARGET, mode: 'auto', state })

const rows = () => getDb().select().from(selfDeployAttempt).orderBy(asc(selfDeployAttempt.id))

function deps(
  results: Record<string, ResultRead> = {},
): PassDeps & { launch: ReturnType<typeof vi.fn> } {
  return {
    launch: vi.fn(async () => {}),
    read: (path) => results[path] ?? { kind: 'missing' },
    now: () => NOW,
  }
}

const pass = (mode: 'off' | 'trial' | 'auto', d = deps()) =>
  selfDeployPass(getDb(), source, REPO, { mode, served: SERVED, stateDir: STATE }, d)

describe('selfDeployPass (#1188)', () => {
  it('in trial records a passed round once and deploys nothing', async () => {
    await round('passed')
    const d = deps()
    expect(await pass('trial', d)).toMatchObject({ action: 'trial', tag: 'v0.31.0' })
    await pass('trial', d)
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toMatchObject([
      {
        tag: 'v0.31.0',
        mode: 'trial',
        outcome: 'trial',
        commitBefore: SERVED,
        commitTarget: TARGET,
      },
    ])
  })

  it('does nothing at all when off', async () => {
    await round('passed')
    const d = deps()
    await pass('off', d)
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toEqual([])
  })

  it('records why a release whose round found something is not deployed', async () => {
    await round('found')
    await pass('auto')
    expect(await rows()).toMatchObject([
      { outcome: 'blocked', reason: 'the release check round of v0.31.0 ended found, not passed' },
    ])
  })

  it('waits while a task is in a busy stage', async () => {
    await round('passed')
    const [i] = await getDb()
      .insert(ingress)
      .values({
        deliveryId: 'd-1',
        event: 'issues',
        payload: {},
        outcome: 'task_created',
        code: 'issue_labeled',
        reason: 'r',
      })
      .returning({ id: ingress.id })
    await getDb().insert(task).values({
      ingressId: i.id,
      repository: REPO,
      issueNumber: 1,
      issueTitle: 't',
      stage: 'build',
    })
    const d = deps()
    expect((await pass('auto', d)).action).toBe('wait')
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows())[0]).toMatchObject({ outcome: 'waiting' })
  })

  it('in auto starts one deploy, keeps it pending without a result and settles it with one', async () => {
    await round('passed')
    const d = deps()
    await pass('auto', d)
    expect(d.launch).toHaveBeenCalledWith({
      attemptId: 1,
      tag: 'v0.31.0',
      commit: TARGET,
      before: SERVED,
    })
    expect((await rows())[0]).toMatchObject({ outcome: 'deploying' })

    // A result that cannot be read leaves it pending, and no second deploy starts.
    const unread = deps({ [resultPath(STATE, 1)]: { kind: 'error', error: 'EIO' } })
    expect(await pass('auto', unread)).toEqual({ action: 'none', reason: 'deploying' })
    expect(unread.launch).not.toHaveBeenCalled()
    expect((await rows())[0]).toMatchObject({ outcome: 'deploying' })

    const rolledBack = deps({
      [resultPath(STATE, 1)]: {
        kind: 'result',
        result: {
          outcome: 'rolled_back',
          reason: 'production serves commit aaaaaaaaaaaa; production is back at aaaaaaaaaaaa',
          commitAfter: SERVED,
          migrated: true,
          backup: '/b/factory.dump',
        },
      },
    })
    await pass('auto', rolledBack)
    expect(rolledBack.launch).not.toHaveBeenCalled()
    const [attempt, next] = await rows()
    expect(attempt).toMatchObject({ outcome: 'rolled_back', commitAfter: SERVED, migrated: true })
    // The tag's deploy ran, so it is not tried again on its own.
    expect(next).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/already ran/) })
  })

  it('fails an attempt that never wrote a result past its limit', async () => {
    await round('passed')
    await getDb()
      .insert(selfDeployAttempt)
      .values({
        tag: 'v0.31.0',
        mode: 'auto',
        outcome: 'deploying',
        reason: 'x',
        commitBefore: SERVED,
        commitTarget: TARGET,
        createdAt: new Date(NOW.getTime() - PENDING_LIMIT_MS - 1),
      })
    await pass('auto')
    expect((await rows())[0]).toMatchObject({
      outcome: 'failed',
      reason: expect.stringMatching(/wrote no result/),
    })
  })

  it('records a deploy that could not start as failed', async () => {
    await round('passed')
    const d = deps()
    d.launch.mockRejectedValueOnce(new Error('systemd-run: no user bus'))
    await pass('auto', d)
    expect((await rows())[0]).toMatchObject({
      outcome: 'failed',
      reason: 'the deploy could not start: systemd-run: no user bus',
    })
  })
})
