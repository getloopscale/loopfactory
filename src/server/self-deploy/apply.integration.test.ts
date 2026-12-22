import { asc, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, releaseCheckRound, selfDeployAttempt, task, type TaskStage } from '../db/schema'
import { DeployHeld, enterRunStage } from '../factory/stages'

import { selfDeployPass, type PassDeps } from './apply'
import { deployFacts, type DeploySource } from './facts'
import { PENDING_LIMIT_MS, resultPath, type ResultRead } from './results'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

const REPO = 'o/factory'
const SERVED = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const OLDER = 'c'.repeat(40)
const STATE = '/state'
const NOW = new Date('2026-12-22T12:00:00Z')

type Published = { tag: string; at: string; sha: string }
let published: Published[]
/** Whether the first commit holds the second, by pair; anything else throws. */
let history: Record<string, boolean>
/** Runs while the pass asks GitHub, after it read the busy tasks. */
let duringRead: (() => Promise<void>) | undefined

beforeEach(async () => {
  await getPool().query(
    'truncate table self_deploy_attempt, release_check_finding, release_check_journey, release_check_round, stage_event, task, ingress restart identity cascade',
  )
  published = [{ tag: 'v0.31.0', at: '2026-12-22T09:00:00Z', sha: TARGET }]
  history = { [`${TARGET}>${SERVED}`]: true }
  duringRead = undefined
})

const source: DeploySource = {
  releases: async () =>
    published.map((r) => ({ tag: r.tag, publishedAt: new Date(r.at) })).reverse(),
  commitOf: async (_repository, tag) => {
    const found = published.find((r) => r.tag === tag)
    if (!found) throw new Error(`no tag ${tag}`)
    return found.sha
  },
  contains: async (_repository, descendant, ancestor) => {
    await duringRead?.()
    const known = history[`${descendant}>${ancestor}`]
    if (known === undefined) throw new Error('GitHub answered 502 comparing')
    return known
  },
}

const round = (
  state: 'running' | 'passed' | 'found' | 'incomplete',
  tag = 'v0.31.0',
  sha = TARGET,
) => getDb().insert(releaseCheckRound).values({ repository: REPO, tag, sha, mode: 'auto', state })

async function taskIn(stage: TaskStage) {
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: `d-${stage}-${Math.random()}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await getDb()
    .insert(task)
    .values({ ingressId: i.id, repository: REPO, issueNumber: i.id, issueTitle: 't', stage })
    .returning({ id: task.id })
  return t.id
}

const rows = () => getDb().select().from(selfDeployAttempt).orderBy(asc(selfDeployAttempt.id))

function deps(
  results: Record<string, ResultRead> = {},
  unit: boolean | null = false,
): PassDeps & { launch: ReturnType<typeof vi.fn> } {
  return {
    launch: vi.fn(async () => {}),
    unitActive: async () => unit,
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

  it('settles a pending deploy when off, so runs can start again', async () => {
    await round('passed')
    await pass('auto')
    const id = await taskIn('intake')
    const off = deps({
      [resultPath(STATE, 1)]: {
        kind: 'result',
        result: {
          outcome: 'deployed',
          reason: 'production serves v0.31.0 (bbbbbbbbbbbb)',
          commitAfter: TARGET,
          migrated: false,
          backup: '/b/factory.dump',
        },
      },
    })
    expect(await pass('off', off)).toEqual({ action: 'none', reason: 'off' })
    expect(off.launch).not.toHaveBeenCalled()
    expect((await rows())[0]).toMatchObject({ outcome: 'deployed', commitAfter: TARGET })
    await enterRunStage(getDb(), id, 'sandbox')
  })

  it('records why a release whose round found something is not deployed', async () => {
    await round('found')
    await pass('auto')
    expect(await rows()).toMatchObject([
      { outcome: 'blocked', reason: 'the release check round of v0.31.0 ended found, not passed' },
    ])
  })

  it('does not deploy a tag that moved after its round passed', async () => {
    await round('passed', 'v0.31.0', OLDER)
    const d = deps()
    await pass('auto', d)
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows())[0]).toMatchObject({
      outcome: 'blocked',
      commitTarget: TARGET,
      reason: expect.stringMatching(/but its release check round passed on cccccccccccc/),
    })
  })

  it('does not deploy a release whose history diverged from, or is behind, the served commit', async () => {
    await round('passed')
    history = { [`${TARGET}>${SERVED}`]: false }
    const d = deps()
    await pass('auto', d)
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows())[0]).toMatchObject({
      outcome: 'blocked',
      reason: expect.stringMatching(/older or its history diverged/),
    })
  })

  it('takes only the newest of several releases, and says why an older passed one is not deployed', async () => {
    published = [
      { tag: 'v0.30.0', at: '2026-12-21T09:00:00Z', sha: OLDER },
      { tag: 'v0.31.0', at: '2026-12-22T09:00:00Z', sha: TARGET },
    ]
    await round('passed', 'v0.30.0', OLDER)
    const facts = await deployFacts(getDb(), source, REPO, { mode: 'auto', served: SERVED })
    expect(facts).toMatchObject({
      release: { tag: 'v0.31.0', commit: TARGET },
      round: null,
      releaseHoldsServed: true,
      skipped: { tag: 'v0.30.0', commit: OLDER },
    })
    const d = deps()
    await pass('auto', d)
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toMatchObject([
      {
        tag: 'v0.30.0',
        outcome: 'blocked',
        reason: expect.stringMatching(/v0\.31\.0 came after it/),
      },
      { tag: 'v0.31.0', outcome: 'blocked', reason: 'v0.31.0 has no release check round' },
    ])
  })

  it('waits while a task is in a busy stage', async () => {
    await round('passed')
    await taskIn('build')
    const d = deps()
    expect((await pass('auto', d)).action).toBe('wait')
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows())[0]).toMatchObject({ outcome: 'waiting' })
  })

  it('does not start a deploy when a task became busy after the first read', async () => {
    await round('passed')
    duringRead = async () => {
      duringRead = undefined
      await taskIn('sandbox')
    }
    const d = deps()
    expect(await pass('auto', d)).toMatchObject({ action: 'wait' })
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toMatchObject([{ outcome: 'waiting' }])
  })

  it('keeps a run from entering its first busy stage while a deploy runs, and lets it once it ended', async () => {
    await round('passed')
    const id = await taskIn('intake')
    await pass('auto')
    await expect(enterRunStage(getDb(), id, 'sandbox')).rejects.toBeInstanceOf(DeployHeld)
    const [row] = await getDb().select({ stage: task.stage }).from(task).where(eq(task.id, id))
    expect(row.stage).toBe('intake')

    await getDb().update(selfDeployAttempt).set({ outcome: 'deployed' })
    await enterRunStage(getDb(), id, 'sandbox')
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

  it('keeps an old attempt whose unit still runs or whose result cannot be read, and fails one whose unit is gone', async () => {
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
    await pass('auto', deps({}, true))
    expect((await rows())[0]).toMatchObject({ outcome: 'deploying' })
    await pass('auto', deps({ [resultPath(STATE, 1)]: { kind: 'error', error: 'EIO' } }, false))
    expect((await rows())[0]).toMatchObject({ outcome: 'deploying' })
    await pass('auto', deps({}, false))
    expect((await rows())[0]).toMatchObject({
      outcome: 'failed',
      reason: 'the deploy wrote no result and its unit is gone',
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
