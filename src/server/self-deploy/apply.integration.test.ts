import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { gateFromEnv, GATE_MS } from './gate'
import { asc, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, releaseCheckRound, selfDeployAttempt, task, type TaskStage } from '../db/schema'
import { DeployHeld, enterRunStage } from '../factory/stages'

import { selfDeployPass, type PassDeps } from './apply'
import { StagingReadError } from '../release-check/staging'
import { RateLimited } from '../github/rate-limit'
import { versionWindow } from './tags'
import type { DeploySource } from './facts'
import { PENDING_LIMIT_MS, resultPath, type ResultRead } from './results'

const spawnStage = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: spawnStage,
}))

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

const REPO = 'o/self-deploy-provenance'
const SERVED = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const OLDER = 'c'.repeat(40)
const STATE = '/state'
const NOW = new Date('2026-12-22T12:00:00Z')

let published: { tag: string; commit: string }[]
let history: Record<string, boolean>
beforeEach(async () => {
  await getPool().query(
    'truncate table self_deploy_attempt, release_check_finding, release_check_journey, release_check_round, stage_event, task, ingress restart identity cascade',
  )
  published = [{ tag: 'v0.31.0', commit: TARGET }]
  history = { [TARGET]: true }
})
const source: DeploySource = {
  tags: async () => published,
  contains: async (_, commit, ancestor) => ancestor === SERVED && (history[commit] ?? false),
}
const passed = (tag = 'v0.31.0', commitTarget = TARGET) =>
  getDb()
    .insert(selfDeployAttempt)
    .values({ tag, commitTarget, outcome: 'gate_passed', reason: 'ok', mode: 'auto' })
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
    gate: vi.fn(async () => {}),
    launch: vi.fn(async () => {}),
    unitActive: async () => unit,
    read: (path) => results[path] ?? { kind: 'missing' },
    now: () => NOW,
  }
}

const pass = (mode: 'off' | 'trial' | 'auto', d = deps()) =>
  selfDeployPass(getDb(), source, REPO, { mode, served: SERVED, stateDir: STATE }, d)

describe('selfDeployPass (#1188)', () => {
  it('records one trial decision for a passed gate without launching production', async () => {
    await passed()
    const d = deps()
    expect(await pass('trial', d)).toMatchObject({ action: 'trial', tag: 'v0.31.0' })
    await pass('trial', d)
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows()).slice(1)).toMatchObject([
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
    const d = deps()
    await pass('off', d)
    expect(d.launch).not.toHaveBeenCalled()
    expect(d.gate).not.toHaveBeenCalled()
    expect(await rows()).toEqual([])
  })

  it('settles a pending deploy when off, so runs can start again', async () => {
    await passed()
    await pass('auto')
    const id = await taskIn('intake')
    const off = deps({
      [resultPath(STATE, 2)]: {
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
    expect((await rows())[1]).toMatchObject({ outcome: 'deployed', commitAfter: TARGET })
    await enterRunStage(getDb(), id, 'sandbox')
  })

  it('records every failed tag read and recovers from a fresh listing', async () => {
    const d = deps()
    const listing = vi
      .spyOn(source, 'tags')
      .mockRejectedValue(new Error('git ls-remote unavailable'))
    try {
      await pass('auto', d)
      await pass('auto', d)
      expect((await rows()).map((r) => r.reason)).toEqual([
        'git ls-remote unavailable',
        'git ls-remote unavailable',
      ])
      expect(d.gate).not.toHaveBeenCalled()
      expect(d.launch).not.toHaveBeenCalled()
    } finally {
      listing.mockRestore()
    }
    expect((await pass('auto', d)).action).toBe('gate')
  })
  it('keeps each failed production tag read in history and rechecks the tag before retrying', async () => {
    await passed()
    const results: Record<string, ResultRead> = {}
    const d = deps(results)
    for (const id of [2, 3]) {
      expect((await pass('auto', d)).action).toBe('deploy')
      results[resultPath(STATE, id)] = {
        kind: 'result',
        result: {
          outcome: 'read_failed',
          reason: 'git fetch unavailable',
          commitAfter: SERVED,
          migrated: false,
          backup: null,
        },
      }
    }
    published[0].commit = OLDER
    history[OLDER] = true
    expect(await pass('auto', d)).toMatchObject({ action: 'gate', commit: OLDER })
    const attempts = await rows()
    expect(attempts.map((row) => row.outcome)).toEqual([
      'gate_passed',
      'read_failed',
      'read_failed',
      'gate_passed',
    ])
    for (const row of attempts.slice(1, 3))
      expect(row).toMatchObject({ commitTarget: TARGET, reason: 'git fetch unavailable' })
    expect(d.launch).toHaveBeenCalledTimes(2)
  })
  it('records recurring staging fetch failures without consuming a gate result', async () => {
    const d = deps()
    d.gate = async () => {
      throw new StagingReadError('git fetch unavailable')
    }
    await pass('auto', d)
    await pass('auto', d)
    expect((await rows()).map((r) => r.outcome)).toEqual(['read_failed', 'read_failed'])
    await pass('auto')
    expect((await rows()).at(-1)?.outcome).toBe('gate_passed')
  })
  it('records a rate limited comparison before propagating it and starts nothing', async () => {
    const d = deps()
    const error = new RateLimited(403, 'core', NOW, 'refused')
    vi.spyOn(source, 'contains').mockRejectedValueOnce(error)
    await expect(pass('auto', d)).rejects.toBe(error)
    expect((await rows())[0]).toMatchObject({ outcome: 'read_failed', reason: error.message })
    expect(d.gate).not.toHaveBeenCalled()
    expect(d.launch).not.toHaveBeenCalled()
  })
  it('records an unreadable served identity without starting work', async () => {
    const d = deps()
    await selfDeployPass(getDb(), source, REPO, { mode: 'auto', served: null, stateDir: STATE }, d)
    expect((await rows())[0]).toMatchObject({
      outcome: 'read_failed',
      reason: expect.stringContaining('served commit'),
    })
    expect(d.gate).not.toHaveBeenCalled()
    expect(d.launch).not.toHaveBeenCalled()
  })
  it('requires another gate for a moved tag', async () => {
    await passed('v0.31.0', OLDER)
    const d = deps()
    await pass('auto', d)
    expect(d.gate).toHaveBeenCalledWith(published[0])
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows())[1]).toMatchObject({ outcome: 'gate_passed', commitTarget: TARGET })
  })
  it('records a failed gate once without deploying the failed commit', async () => {
    const d = deps()
    d.gate = vi.fn(async () => {
      throw new Error('health failed')
    })
    await pass('auto', d)
    await pass('auto', d)
    expect(d.gate).toHaveBeenCalledTimes(1)
    expect((await rows())[0]).toMatchObject({
      outcome: 'gate_failed',
      reason: expect.stringContaining('health failed'),
    })
    expect(d.launch).not.toHaveBeenCalled()
  })
  it('serializes gates and selects the newest passing descendant after three arrivals during a gate', async () => {
    const d = deps()
    let concurrent: Awaited<ReturnType<typeof pass>> | undefined
    d.gate = async () => {
      concurrent = await pass('auto')
      published = [
        { tag: 'v0.34.0', commit: 'pending' },
        { tag: 'v0.33.0', commit: 'divergent' },
        { tag: 'v0.32.0', commit: 'new' },
        ...published,
      ]
      history.new = true
      history.pending = true
    }
    await pass('auto', d)
    expect(concurrent).toMatchObject({ action: 'none', reason: 'pass running' })
    await passed('v0.32.0', 'new')
    await passed('v0.33.0', 'divergent')
    await pass('auto', d)
    expect(d.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ commit: 'new' }))
  })
  it('waits for an active build before the limit, naming it, and deploys despite a long round with findings once the limit passed (#1933)', async () => {
    await passed()
    const busy = await taskIn('build')
    await getDb()
      .insert(releaseCheckRound)
      .values({ repository: REPO, tag: 'v0.31.0', sha: TARGET, mode: 'auto', state: 'found' })
    const d = deps()
    expect(await pass('auto', d)).toMatchObject({ action: 'waiting', tasks: [busy] })
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows()).at(-1)).toMatchObject({
      outcome: 'waiting',
      reason: expect.stringMatching(/^waiting_for_runs: tasks /),
    })

    await getDb()
      .update(selfDeployAttempt)
      .set({ createdAt: new Date(NOW.getTime() - 91 * 60_000) })
      .where(eq(selfDeployAttempt.outcome, 'gate_passed'))
    expect((await pass('auto', d)).action).toBe('deploy')
    expect(d.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ commit: TARGET }))
  })
  it('keeps a run from entering its first busy stage while a deploy runs, and lets it once it ended', async () => {
    await passed()
    const id = await taskIn('intake')
    await pass('auto')
    await expect(enterRunStage(getDb(), id, 'sandbox')).rejects.toBeInstanceOf(DeployHeld)
    const [row] = await getDb().select({ stage: task.stage }).from(task).where(eq(task.id, id))
    expect(row.stage).toBe('intake')

    await getDb().update(selfDeployAttempt).set({ outcome: 'deployed' })
    await enterRunStage(getDb(), id, 'sandbox')
  })

  it('in auto starts one deploy, keeps it pending without a result and settles it with one', async () => {
    await passed()
    const d = deps()
    await pass('auto', d)
    expect(d.launch).toHaveBeenCalledWith({
      attemptId: 2,
      tag: 'v0.31.0',
      commit: TARGET,
      before: SERVED,
    })
    expect((await rows())[1]).toMatchObject({ outcome: 'deploying' })

    // A result that cannot be read leaves it pending, and no second deploy starts.
    const unread = deps({ [resultPath(STATE, 2)]: { kind: 'error', error: 'EIO' } })
    expect(await pass('auto', unread)).toEqual({ action: 'none', reason: 'deploying' })
    expect(unread.launch).not.toHaveBeenCalled()
    expect(unread.gate).not.toHaveBeenCalled()
    expect((await rows())[1]).toMatchObject({ outcome: 'deploying' })

    const rolledBack = deps({
      [resultPath(STATE, 2)]: {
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
    const [, attempt, next] = await rows()
    expect(attempt).toMatchObject({ outcome: 'rolled_back', commitAfter: SERVED, migrated: true })
    // The tag's deploy ran, so it is not tried again on its own.
    expect(next).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/already ran/) })
  })

  it('keeps an old attempt whose unit still runs or whose result cannot be read, and fails one whose unit is gone', async () => {
    await passed()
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
    expect((await rows())[1]).toMatchObject({ outcome: 'deploying' })
    await pass('auto', deps({ [resultPath(STATE, 2)]: { kind: 'error', error: 'EIO' } }, false))
    expect((await rows())[1]).toMatchObject({ outcome: 'deploying' })
    await pass('auto', deps({}, false))
    expect((await rows())[1]).toMatchObject({
      outcome: 'failed',
      reason: 'the deploy wrote no result and its unit is gone',
    })
  })

  it('records a deploy that could not start as failed', async () => {
    await passed()
    const d = deps()
    d.launch.mockRejectedValueOnce(new Error('systemd-run: no user bus'))
    await pass('auto', d)
    expect((await rows())[1]).toMatchObject({
      outcome: 'failed',
      reason: 'the deploy could not start: systemd-run: no user bus',
    })
  })
})

it.each(['fetch', 'checkout', 'rev-parse'])(
  'records every git %s deadline and gates the same commit after recovery',
  async (operation) => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-deadline-'))
    writeFileSync(join(dir, '.env.local'), 'DATABASE_URL=postgres://localhost/staging')
    const env = {
      FACTORY_RELEASE_CHECK_MODE: 'off',
      FACTORY_RELEASE_CHECK_STAGING_DIR: dir,
      FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'gate.service',
      FACTORY_RELEASE_CHECK_STAGING_URL: 'https://gate.example',
      FACTORY_SELF_DEPLOY_STAGING_KEY: 'lfk_gate',
    }
    const d = deps()
    const calls: string[] = []
    spawnStage.mockImplementation((command: string, args: string[]) => {
      calls.push(command + ' ' + args[0])
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      })
      if (args[0] !== operation)
        queueMicrotask(() => {
          if (args[0] === 'rev-parse') child.stdout.write(TARGET)
          child.emit('close', 0)
        })
      return child
    })
    d.gate = async (version) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const result = gateFromEnv(version, env).catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(GATE_MS)
        throw await result
      } finally {
        vi.useRealTimers()
      }
    }
    try {
      await pass('auto', d)
      await pass('auto', d)
      expect((await rows()).map((r) => r.outcome)).toEqual(['read_failed', 'read_failed'])
      expect(
        (await rows()).every(
          (r) => r.commitTarget === TARGET && r.reason.includes('git ' + operation),
        ),
      ).toBe(true)
      expect(calls.filter((call) => call === 'git ' + operation)).toHaveLength(2)
      expect(d.launch).not.toHaveBeenCalled()
      const recovered = deps()
      await pass('auto', recovered)
      expect(recovered.gate).toHaveBeenCalledWith({ tag: 'v0.31.0', commit: TARGET })
      expect((await rows()).at(-1)?.outcome).toBe('gate_passed')
    } finally {
      spawnStage.mockReset()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it('records a blocked decision once and reconsiders it when ancestry changes', async () => {
  await passed()
  history[TARGET] = false
  const d = deps()
  await pass('auto', d)
  await pass('auto', d)
  expect((await rows()).map((r) => r.outcome)).toEqual(['gate_passed', 'blocked'])
  expect(d.launch).not.toHaveBeenCalled()
  history[TARGET] = true
  await pass('auto', d)
  expect((await rows()).map((r) => r.outcome)).toEqual(['gate_passed', 'blocked', 'deploying'])
  expect(d.launch).toHaveBeenCalledTimes(1)
})
it('abandons the whole pass when a later comparison fails after a deployable tag', async () => {
  await passed()
  published.push({ tag: 'v0.30.0', commit: OLDER })
  const compare = vi
    .spyOn(source, 'contains')
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error('comparison unavailable'))
  const d = deps()
  try {
    await pass('auto', d)
    expect(d.gate).not.toHaveBeenCalled()
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows()).at(-1)).toMatchObject({
      outcome: 'read_failed',
      reason: 'comparison unavailable',
    })
  } finally {
    compare.mockRestore()
  }
})

it('gates only the ten newest tags, one per pass oldest first, and never deploys the eleventh', async () => {
  const versions = Array.from({ length: 11 }, (_, i) => ({
    tag: 'v1.0.' + i,
    commit: String(i).padStart(40, '0'),
  }))
  published = versionWindow(versions.map((v) => v.commit + '\trefs/tags/' + v.tag).join('\n'))
  for (const v of versions) history[v.commit] = true
  const d = deps()
  for (const v of versions.slice(1)) {
    expect(await pass('trial', d)).toMatchObject({ action: 'gate', ...v })
  }
  expect(d.gate).toHaveBeenCalledTimes(10)
  expect(d.gate).not.toHaveBeenCalledWith(versions[0])
  await passed(versions[0].tag, versions[0].commit)
  for (const v of versions.slice(1)) history[v.commit] = false
  expect((await pass('auto', d)).action).toBe('blocked')
  expect(d.launch).not.toHaveBeenCalled()
})

it('deploys the newest passing descendant below pending, failed and divergent tags', async () => {
  published = [5, 4, 3, 2, 1].map((n) => ({ tag: 'v1.0.' + n, commit: String(n).repeat(40) }))
  for (const [index, v] of published.entries()) {
    history[v.commit] = index !== 2
    if (index > 1) await passed(v.tag, v.commit)
  }
  await getDb().insert(selfDeployAttempt).values({
    mode: 'auto',
    tag: published[1].tag,
    commitTarget: published[1].commit,
    outcome: 'gate_failed',
    reason: 'board failed',
  })
  const d = deps()
  expect(await pass('auto', d)).toMatchObject({ action: 'deploy', ...published[3] })
  expect(d.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(published[3]))
  expect(d.gate).not.toHaveBeenCalled()
})

it('records a rate limit on a later ancestry comparison even when the first tag passed', async () => {
  await passed()
  published.push({ tag: 'v0.30.0', commit: OLDER })
  const d = deps()
  const error = new RateLimited(403, 'core', NOW, 'refused')
  const compare = vi
    .spyOn(source, 'contains')
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(error)
  try {
    await expect(pass('auto', d)).rejects.toBe(error)
    expect(compare).toHaveBeenLastCalledWith(REPO, OLDER, SERVED)
    expect((await rows()).at(-1)).toMatchObject({ outcome: 'read_failed', reason: error.message })
    expect(d.launch).not.toHaveBeenCalled()
    expect(d.gate).not.toHaveBeenCalled()
  } finally {
    compare.mockRestore()
  }
})
