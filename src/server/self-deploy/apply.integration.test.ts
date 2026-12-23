import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { asc, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, releaseCheckRound, selfDeployAttempt, task, type TaskStage } from '../db/schema'
import * as providers from '../factory/sandbox-provider'
import { DeployHeld, enterRunStage } from '../factory/stages'

import { health } from '../panel/queries'
import { buildCommit } from '../factory/build-identity'
import { GATE_MS, stagingGate } from '../release-check/gate'
import { RateLimited } from '../github/rate-limit'
import { selfDeployPass, type PassDeps } from './apply'
import { SELF_DEPLOY_WINDOW } from './decide'
import { type DeploySource } from './facts'
import { readResult, PENDING_LIMIT_MS, resultPath, type ResultRead } from './results'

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

type Published = { tag: string; sha: string }
let published: Published[]
/** Whether the first commit holds the second, by pair; anything else throws. */
let history: Record<string, boolean>
/** Runs while the pass asks GitHub, before claiming the gate. */
let duringRead: (() => Promise<void>) | undefined

beforeEach(async () => {
  await getPool().query(
    'truncate table self_deploy_attempt, release_check_finding, release_check_journey, release_check_round, stage_event, task, ingress restart identity cascade',
  )
  published = [{ tag: 'v0.31.0', sha: TARGET }]
  history = { [`${TARGET}>${SERVED}`]: true }
  duringRead = undefined
})

const source: DeploySource = {
  tags: async () => new Map(published.map(({ tag, sha }) => [tag, sha])),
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
    gate: vi.fn(async () => ({ ok: true, reason: 'passed' })),
    launch: vi.fn(async () => {}),
    unitActive: async () => unit,
    read: (path) => results[path] ?? { kind: 'missing' },
    now: () => NOW,
  }
}

const pass = (mode: 'off' | 'trial' | 'auto', d = deps()) =>
  selfDeployPass(getDb(), source, REPO, { mode, served: SERVED, stateDir: STATE }, d)

describe('selfDeployPass (#1188)', () => {
  it('in trial records a passed gate once and deploys nothing', async () => {
    const d = deps()
    expect(await pass('trial', d)).toMatchObject({ action: 'trial', tag: 'v0.31.0' })
    await pass('trial', d)
    expect(d.gate).toHaveBeenCalledOnce()
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toMatchObject([
      { outcome: 'gate_passed' },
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
    expect(await rows()).toEqual([])
  })

  it('settles a pending deploy when off, so runs can start again', async () => {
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
    expect((await rows()).at(-1)).toMatchObject({ outcome: 'deployed', commitAfter: TARGET })
    await enterRunStage(getDb(), id, 'sandbox')
  })

  it('deploys during build even if another task starts during the ancestry read and a long round found issues', async () => {
    await round('found')
    await taskIn('build')
    duringRead = async () => {
      duringRead = undefined
      await taskIn('sandbox')
    }
    const d = deps()
    expect((await pass('auto', d)).action).toBe('deploy')
    expect(d.launch).toHaveBeenCalledOnce()
    expect(await getDb().select({ stage: task.stage }).from(task).orderBy(task.id)).toEqual([
      { stage: 'build' },
      { stage: 'sandbox' },
    ])
  })

  it('records the drain without waiting for systemd while the deploy is within its limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'drain-'))
    try {
      await pass('auto')
      writeFileSync(
        resultPath(dir, 2) + '.drain',
        JSON.stringify('drain failed: listing timed out'),
      )
      const unitActive = vi.fn(async () => null)
      await selfDeployPass(
        getDb(),
        source,
        REPO,
        { mode: 'off', served: SERVED, stateDir: dir },
        { ...deps(), unitActive },
      )
      expect(unitActive).not.toHaveBeenCalled()
      expect(await rows()).toMatchObject([
        { outcome: 'gate_passed' },
        { outcome: 'deploying' },
        { outcome: 'drained', reason: 'drain failed: listing timed out' },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recovers a drain after database restore even if the unit never writes its result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'drain-'))
    try {
      await pass('auto')
      writeFileSync(resultPath(dir, 2) + '.drain', JSON.stringify('two workers drained'))
      const settle = (active: boolean) =>
        selfDeployPass(
          getDb(),
          source,
          REPO,
          { mode: 'off', served: SERVED, stateDir: dir },
          { ...deps({}, active), now: () => new Date(+NOW + PENDING_LIMIT_MS + 1) },
        )
      await Promise.all([settle(true), settle(true)])
      expect(await rows()).toMatchObject([
        { outcome: 'gate_passed' },
        { outcome: 'deploying' },
        { outcome: 'drained', reason: 'two workers drained' },
      ])
      await getDb().delete(selfDeployAttempt).where(eq(selfDeployAttempt.outcome, 'drained'))
      await Promise.all([settle(false), settle(false)])
      expect(await rows()).toMatchObject([
        { outcome: 'gate_passed' },
        { outcome: 'failed' },
        { outcome: 'drained', reason: 'two workers drained' },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it.each([
    ['its unit is gone past the limit', undefined, 'failed'],
    ['it wrote a result without drain evidence', 'deployed', 'deployed'],
  ] as const)(
    'settles an attempt whose drain record is unreadable when %s, and records why',
    async (_when, written, outcome) => {
      const dir = mkdtempSync(join(tmpdir(), 'drain-'))
      try {
        await pass('auto')
        writeFileSync(resultPath(dir, 2) + '.drain', '{')
        const results: Record<string, ResultRead> = written
          ? {
              [resultPath(dir, 2)]: {
                kind: 'result',
                result: {
                  outcome: written,
                  reason: 'healthy',
                  commitAfter: TARGET,
                  migrated: false,
                  backup: null,
                },
              },
            }
          : {}
        await selfDeployPass(
          getDb(),
          source,
          REPO,
          { mode: 'off', served: SERVED, stateDir: dir },
          { ...deps(results, false), now: () => new Date(+NOW + PENDING_LIMIT_MS + 1) },
        )
        expect(await rows()).toMatchObject([
          { outcome: 'gate_passed' },
          { outcome, reason: expect.stringContaining('drain record') },
        ])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
  it('gates three arrivals in order and deploys only the newest passing descendant', async () => {
    const d = deps()
    const gated: string[] = []
    d.gate = async ({ tag }, progress) => {
      gated.push(tag)
      await progress('health passed')
      if (gated.length === 1) {
        published.push(
          ...['d', 'e', 'f'].map((letter, i) => ({
            tag: `v0.3${i + 2}.0`,
            sha: letter.repeat(40),
          })),
        )
        history['d'.repeat(40) + '>' + SERVED] = true
        history['e'.repeat(40) + '>' + SERVED] = false
        history['f'.repeat(40) + '>' + SERVED] = true
        expect((await pass('auto', d)).action).toBe('none')
      }
      return { ok: tag !== 'v0.34.0', reason: tag }
    }
    for (let n = 0; n < 4; n++) await pass('trial', d)
    // Even v0.33.0 enters staging. Its history rules it out for production.
    expect(gated).toEqual(['v0.31.0', 'v0.32.0', 'v0.33.0', 'v0.34.0'])
    await Promise.all([pass('auto', d), pass('auto', d)])
    expect(d.launch).toHaveBeenCalledOnce()
    expect(d.launch).toHaveBeenCalledWith(expect.objectContaining({ tag: 'v0.32.0' }))
    expect((await rows()).filter((r) => r.outcome === 'gate_step')).toHaveLength(4)
  })

  it('chooses the newest passing descendant over a newer release whose gate is pending', async () => {
    await pass('trial')
    published.push({ tag: 'v0.32.0', sha: OLDER })
    history[OLDER + '>' + SERVED] = true
    const d = deps()
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', tag: 'v0.31.0' })
    expect(d.launch).toHaveBeenCalledOnce()
    expect(d.gate).not.toHaveBeenCalled()
  })

  const refusals = {
    failure: () => new Error('GitHub answered 502'),
    'rate limit': () =>
      new RateLimited(403, 'core', new Date(+NOW + 3_600_000), 'API rate limit exceeded'),
  }
  it.each(
    (['failure', 'rate limit'] as const).flatMap<[string, string, keyof typeof refusals]>(
      (refusal) => [
        ['the tag listing', 'list the version tags', refusal],
        ['a comparison', 'compare v0.31.0 with the served commit', refusal],
      ],
    ),
  )('changes nothing when %s cannot be read (%s, a %s)', async (_what, said, refusal) => {
    await pass('trial')
    const refuse = refusals[refusal]
    const broken: DeploySource = {
      tags: async () => {
        if (said === 'list the version tags') throw refuse()
        return source.tags()
      },
      contains: async () => {
        throw refuse()
      },
    }
    const before = await rows()
    const d = deps()
    const env = { mode: 'auto' as const, served: SERVED, stateDir: STATE }
    for (let n = 0; n < 2; n++)
      expect(await selfDeployPass(getDb(), broken, REPO, env, d)).toMatchObject({
        action: 'blocked',
        reason: expect.stringContaining(`could not ${said}`),
      })
    expect(d.launch).not.toHaveBeenCalled()
    expect(d.gate).not.toHaveBeenCalled()
    // One row says why; the next pass reads everything again.
    expect(await rows()).toMatchObject([
      ...before.map((r) => ({ outcome: r.outcome })),
      { outcome: 'blocked', tag: '', reason: expect.stringContaining(refuse().message) },
    ])
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', tag: 'v0.31.0' })
  })

  it('shows a recurring listing failure first on Health after a successful deploy', async () => {
    const broken = {
      ...source,
      tags: async () => {
        throw new Error('origin unavailable')
      },
    }
    const d = deps()
    const unread = (served: string) =>
      selfDeployPass(getDb(), broken, REPO, { mode: 'auto', served, stateDir: STATE }, d)
    await unread(SERVED)
    await unread(SERVED)
    expect(await rows()).toHaveLength(1)
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
    d.read = () => ({
      kind: 'result',
      result: {
        outcome: 'deployed',
        reason: 'healthy',
        commitAfter: TARGET,
        migrated: false,
        backup: null,
      },
    })
    await Promise.all([unread(TARGET), unread(TARGET)])
    await unread(TARGET)
    const report = await health(getDb(), NOW)
    expect(report.servedCommit).toBe(buildCommit())
    expect(report.selfDeploys).toMatchObject([
      {
        outcome: 'blocked',
        tag: '',
        commitBefore: TARGET,
        reason: expect.stringContaining('origin unavailable'),
      },
      { outcome: 'deployed', commitAfter: TARGET },
      { outcome: 'gate_passed' },
      { outcome: 'blocked', commitBefore: SERVED },
    ])
    expect(d.launch).toHaveBeenCalledOnce()
  })

  it('records a repeated trial decision after a different tag intervenes', async () => {
    await pass('trial')
    published.push({ tag: 'v0.32.0', sha: OLDER })
    history[OLDER + '>' + SERVED] = true
    await pass('trial')
    published.pop()
    await pass('trial')
    await pass('trial')
    expect((await rows()).filter((r) => r.outcome === 'trial').map((r) => r.tag)).toEqual([
      'v0.31.0',
      'v0.32.0',
      'v0.31.0',
    ])
  })

  it('records consecutive read failures when production or the mode changes', async () => {
    const broken = {
      ...source,
      tags: async () => {
        throw new Error('offline')
      },
    }
    for (const [mode, served] of [
      ['trial', SERVED],
      ['auto', SERVED],
      ['auto', TARGET],
      ['auto', TARGET],
    ] as const)
      await selfDeployPass(getDb(), broken, REPO, { mode, served, stateDir: STATE }, deps())
    expect(await rows()).toMatchObject([
      { outcome: 'blocked', mode: 'trial', commitBefore: SERVED },
      { outcome: 'blocked', mode: 'auto', commitBefore: SERVED },
      { outcome: 'blocked', mode: 'auto', commitBefore: TARGET },
    ])
  })

  it('records a rate limit before the first gate even for a pending release', async () => {
    const d = deps()
    const error = refusals['rate limit']()
    const limited = {
      ...source,
      contains: async () => {
        throw error
      },
    }
    const env = { mode: 'auto' as const, served: SERVED, stateDir: STATE }
    expect(await selfDeployPass(getDb(), limited, REPO, env, d)).toMatchObject({
      action: 'blocked',
    })
    expect(await rows()).toMatchObject([
      { outcome: 'blocked', reason: expect.stringContaining(error.message) },
    ])
    expect(d.gate).not.toHaveBeenCalled()
    expect(d.launch).not.toHaveBeenCalled()
  })

  it('records a failed tag refresh after a gate and waits for a fresh read before deploying', async () => {
    const d = deps()
    const tags = vi
      .fn(source.tags)
      .mockResolvedValueOnce(await source.tags())
      .mockRejectedValueOnce(new Error('git ls-remote failed (128)'))
    const env = { mode: 'auto' as const, served: SERVED, stateDir: STATE }
    const run = () => selfDeployPass(getDb(), { ...source, tags }, REPO, env, d)
    expect(await run()).toMatchObject({ action: 'blocked' })
    expect(tags).toHaveBeenCalledTimes(2)
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toMatchObject([
      { outcome: 'gate_passed', commitTarget: TARGET },
      { outcome: 'blocked', reason: expect.stringContaining('git ls-remote failed (128)') },
    ])
    expect(await run()).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(d.gate).toHaveBeenCalledOnce()
    expect(d.launch).toHaveBeenCalledOnce()
  })

  it('does nothing when the listing lacks a commit for a version tag', async () => {
    await pass('trial')
    published[0].sha = ''
    const d = deps()
    expect(await pass('auto', d)).toMatchObject({
      action: 'blocked',
      reason: expect.stringContaining('could not read the commit of v0.31.0'),
    })
    expect(d.launch).not.toHaveBeenCalled()
    expect(d.gate).not.toHaveBeenCalled()
  })

  it('reads the whole window: a newer tag moved back to the served commit hides no older eligible release', async () => {
    await pass('trial')
    published.push({ tag: 'v0.32.0', sha: SERVED })
    const d = deps()
    expect(await pass('auto', d)).toMatchObject({
      action: 'deploy',
      tag: 'v0.31.0',
      commit: TARGET,
    })
    expect(d.launch).toHaveBeenCalledOnce()
  })

  it('changes nothing while production does not say which commit it serves', async () => {
    const d = deps()
    const env = { mode: 'auto' as const, served: null, stateDir: STATE }
    expect(await selfDeployPass(getDb(), source, REPO, env, d)).toMatchObject({
      action: 'blocked',
      reason: 'production does not say which commit it serves',
    })
    expect(d.gate).not.toHaveBeenCalled()
    expect(d.launch).not.toHaveBeenCalled()
  })

  it('never deploys a tag that moved, and gates it again on its new commit', async () => {
    await pass('trial')
    published[0].sha = OLDER
    history[OLDER + '>' + SERVED] = true
    const d = deps()
    d.gate = vi.fn(async () => ({ ok: false, reason: 'the board did not load' }))
    expect((await pass('auto', d)).action).not.toBe('deploy')
    expect(d.launch).not.toHaveBeenCalled()
    expect(d.gate).toHaveBeenCalledOnce()
    expect(d.gate).toHaveBeenCalledWith(
      expect.objectContaining({ tag: 'v0.31.0', commit: OLDER }),
      expect.any(Function),
    )
    expect(await pass('auto', d)).toEqual({ action: 'none', reason: 'pending' })
    expect(d.launch).not.toHaveBeenCalled()
  })

  it('never deploys a passing release that left the window during its gate', async () => {
    const d = deps()
    d.gate = async () => {
      for (let i = 0; i < SELF_DEPLOY_WINDOW; i++) {
        const sha = (i + 1).toString(16).padStart(40, '0')
        published.push({ tag: `v1.0.${i}`, sha })
        history[sha + '>' + SERVED] = true
      }
      return { ok: true, reason: 'passed' }
    }
    expect(await pass('auto', d)).toEqual({ action: 'none', reason: 'pending' })
    expect(await rows()).toMatchObject([{ outcome: 'gate_passed', commitTarget: TARGET }])
    expect(d.launch).not.toHaveBeenCalled()
  })

  it('never gates a release outside the window', async () => {
    published = Array.from({ length: SELF_DEPLOY_WINDOW + 1 }, (_, i) => {
      const sha = (i + 1).toString(16).padStart(40, '0')
      history[sha + '>' + SERVED] = true
      return { tag: `v1.${i}.0`, sha }
    })
    const d = deps()
    const gate = vi.fn(async (_release: { tag: string }) => ({ ok: false, reason: 'failed' }))
    d.gate = gate
    for (let n = 0; n < SELF_DEPLOY_WINDOW + 2; n++) await pass('auto', d)
    const tags = gate.mock.calls.map(([release]) => release.tag)
    expect(tags).toEqual(published.slice(1).map((r) => r.tag))
    expect(tags).not.toContain('v1.0.0')
    expect(d.launch).not.toHaveBeenCalled()
  })
  it('gates older history and the served tag in order, skipping prereleases', async () => {
    published.unshift({ tag: 'v0.29.0', sha: OLDER }, { tag: 'v0.30.0', sha: SERVED })
    history[OLDER + '>' + SERVED] = false
    history[SERVED + '>' + OLDER] = true
    published.push({ tag: 'pre/build', sha: OLDER }, { tag: 'v1.0.0-rc.1', sha: OLDER })
    const d = deps()
    for (let n = 0; n < 4; n++) await pass('trial', d)
    expect(d.gate).toHaveBeenCalledTimes(3)
    for (const [i, commit] of [OLDER, SERVED, TARGET].entries())
      expect(d.gate).toHaveBeenNthCalledWith(
        i + 1,
        expect.objectContaining({ commit }),
        expect.any(Function),
      )
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
  })
  it('gates divergent history once and never deploys it', async () => {
    history[TARGET + '>' + SERVED] = false
    history[SERVED + '>' + TARGET] = false
    const d = deps()
    await pass('auto', d)
    await pass('auto', d)
    expect(d.gate).toHaveBeenCalledOnce()
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toMatchObject([
      { outcome: 'gate_passed', commitTarget: TARGET },
      { outcome: 'blocked', reason: expect.stringMatching(/older or its history diverged/) },
    ])
  })
  it('rejects a tag moved during the gate', async () => {
    const d = deps()
    d.gate = async () => {
      published[0].sha = OLDER
      history[OLDER + '>' + SERVED] = true
      return { ok: true, reason: 'passed' }
    }
    expect(await pass('auto', d)).toMatchObject({
      action: 'blocked',
      reason: expect.stringMatching(/moved/),
    })
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toMatchObject([
      { outcome: 'gate_passed', commitTarget: TARGET },
      { outcome: 'blocked', commitTarget: OLDER, reason: expect.stringMatching(/moved/) },
    ])
  })
  it('keeps a missing or unreadable E2B browser template retryable before staging starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'))
    const imageAvailable = vi
      .fn(async () => false)
      .mockRejectedValueOnce(new Error('provider offline'))
    const provider = vi
      .spyOn(providers, 'sandboxProviderFromEnv')
      .mockReturnValue({ name: 'e2b', imageAvailable, create: vi.fn() })
    try {
      writeFileSync(join(dir, '.env.local'), 'DATABASE_URL=postgres://localhost/gate')
      const d = deps()
      d.gate = stagingGate({
        FACTORY_SANDBOX: 'e2b',
        E2B_API_KEY: 'test',
        FACTORY_GATE_DIR: dir,
        FACTORY_GATE_TOKEN: 'owner',
        FACTORY_GATE_URL: 'https://gate.example',
        DATABASE_URL: 'postgres://localhost/production',
      })
      expect(d.gate).toBeTypeOf('function')
      await pass('auto', d)
      await pass('auto', d)
      expect(imageAvailable.mock.calls).toEqual([['browser'], ['browser']])
      expect(await rows()).toMatchObject([
        { outcome: 'blocked', reason: expect.stringMatching(/browser template/) },
      ])
      expect(await pass('auto')).toMatchObject({ action: 'deploy', commit: TARGET })
    } finally {
      provider.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocks the default browser provider before claiming a gate and retries after configuration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'))
    try {
      writeFileSync(join(dir, '.env.local'), 'DATABASE_URL=postgres://localhost/gate')
      const env = {
        FACTORY_GATE_DIR: dir,
        FACTORY_GATE_TOKEN: 'owner',
        FACTORY_GATE_URL: 'https://gate.example',
        DATABASE_URL: 'postgres://localhost/production',
      }
      const d = deps()
      d.gate = stagingGate(env)
      expect(d.gate).toBeUndefined()
      await pass('auto', d)
      expect(await rows()).toMatchObject([
        { outcome: 'blocked', reason: expect.stringMatching(/FACTORY_SANDBOX.*docker.*e2b/) },
      ])
      expect(stagingGate({ ...env, FACTORY_SANDBOX: 'vercel' })).toBeUndefined()
      expect(stagingGate({ ...env, FACTORY_SANDBOX: 'unknown' })).toBeUndefined()
      expect(stagingGate({ ...env, FACTORY_SANDBOX: 'e2b' })).toBeUndefined()
      expect(stagingGate({ ...env, FACTORY_SANDBOX: 'e2b', E2B_API_KEY: 'test' })).toBeTypeOf(
        'function',
      )
      expect(stagingGate({ ...env, FACTORY_SANDBOX: 'docker' })).toBeTypeOf('function')
      expect(await pass('auto')).toMatchObject({ action: 'deploy', commit: TARGET })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('can gate the same release once missing configuration is supplied', async () => {
    const d = deps()
    d.gate = undefined
    await pass('auto', d)
    await pass('auto', d)
    expect(await rows()).toMatchObject([{ outcome: 'blocked' }])
    expect(d.launch).not.toHaveBeenCalled()
    expect((await pass('auto')).action).toBe('deploy')
  })

  it('retries the oldest gate after staging could not read its tag', async () => {
    const d = deps()
    const reason = 'could not read staging tag'
    d.gate = async () => ({ ok: false, blocked: true, reason })
    expect(await pass('auto', d)).toMatchObject({ action: 'blocked', reason })
    expect(await rows()).toMatchObject([{ outcome: 'blocked', reason }])
    expect(d.launch).not.toHaveBeenCalled()
    expect(await pass('auto')).toMatchObject({ action: 'deploy', commit: TARGET })
  })

  it('never uses a passed long round to override a failed gate', async () => {
    await round('passed')
    const d = deps()
    d.gate = async () => ({ ok: false, reason: 'login failed' })
    await pass('auto', d)
    expect(await rows()).toMatchObject([{ outcome: 'gate_failed', reason: 'login failed' }])
    expect(d.launch).not.toHaveBeenCalled()
  })
  it('rejects a late gate success even before the next pass can expire it', async () => {
    const d = deps()
    let time = NOW
    d.now = () => time
    d.gate = async () => {
      time = new Date(+NOW + GATE_MS)
      return { ok: true, reason: 'passed' }
    }
    await pass('auto', d)
    expect(d.launch).not.toHaveBeenCalled()
    expect(await rows()).toMatchObject([
      { outcome: 'gate_failed', reason: 'staging gate timed out', endedAt: time },
    ])
  })
  it('expires an interrupted gate without authorizing deployment', async () => {
    await getDb()
      .insert(selfDeployAttempt)
      .values({
        tag: published[0].tag,
        mode: 'auto',
        commitTarget: TARGET,
        outcome: 'gating',
        reason: 'started',
        createdAt: new Date(0),
      })
    const d = deps()
    await pass('auto', d)
    expect(await rows()).toMatchObject([{ outcome: 'gate_failed' }])
    expect(d.launch).not.toHaveBeenCalled()
  })
  it('keeps a run from entering its first busy stage while a deploy runs, and lets it once it ended', async () => {
    const id = await taskIn('intake')
    await pass('auto')
    await expect(enterRunStage(getDb(), id, 'sandbox')).rejects.toBeInstanceOf(DeployHeld)
    const [row] = await getDb().select({ stage: task.stage }).from(task).where(eq(task.id, id))
    expect(row.stage).toBe('intake')

    await getDb()
      .update(selfDeployAttempt)
      .set({ outcome: 'deployed' })
      .where(eq(selfDeployAttempt.outcome, 'deploying'))
    await enterRunStage(getDb(), id, 'sandbox')
  })

  it('reconsiders a blocked preflight on a fresh pass without repeating the gate', async () => {
    await pass('auto')
    const d = deps()
    d.read = (path) =>
      readResult(path, () =>
        JSON.stringify({
          outcome: 'blocked',
          reason: 'could not fetch',
          commitAfter: SERVED,
          migrated: false,
          backup: null,
          drain: 'workers drained',
        }),
      )
    history[TARGET + '>' + SERVED] = false
    expect(await pass('auto', d)).toMatchObject({ action: 'blocked' })
    expect(d.launch).not.toHaveBeenCalled()
    expect((await rows())[1]).toMatchObject({ outcome: 'blocked', reason: 'could not fetch' })
    history[TARGET + '>' + SERVED] = true
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(d.gate).not.toHaveBeenCalled()
    expect(d.launch).toHaveBeenCalledOnce()
  })

  it('in auto starts one deploy, keeps it pending without a result and settles it with one', async () => {
    const d = deps()
    await pass('auto', d)
    expect(d.launch).toHaveBeenCalledWith({
      attemptId: 2,
      tag: 'v0.31.0',
      commit: TARGET,
      before: SERVED,
    })
    expect((await rows()).at(-1)).toMatchObject({ outcome: 'deploying' })

    // A result that cannot be read leaves it pending, and no second deploy starts.
    const unread = deps({ [resultPath(STATE, 2)]: { kind: 'error', error: 'EIO' } })
    expect(await pass('auto', unread)).toEqual({ action: 'none', reason: 'deploying' })
    expect(unread.launch).not.toHaveBeenCalled()
    expect((await rows()).at(-1)).toMatchObject({ outcome: 'deploying' })

    const rolledBack = deps({
      [resultPath(STATE, 2)]: {
        kind: 'result',
        result: {
          outcome: 'rolled_back',
          drain: 'workers drained',
          reason: 'production serves commit aaaaaaaaaaaa; production is back at aaaaaaaaaaaa',
          commitAfter: SERVED,
          migrated: true,
          backup: '/b/factory.dump',
        },
      },
    })
    await pass('auto', rolledBack)
    expect(rolledBack.launch).not.toHaveBeenCalled()
    const [, attempt] = await rows()
    expect(attempt).toMatchObject({ outcome: 'rolled_back', commitAfter: SERVED, migrated: true })
    // The tag's deploy ran, so it is not tried again on its own.
    expect((await rows()).map((r) => r.outcome)).toEqual(['gate_passed', 'rolled_back', 'drained'])
  })

  it.each(['deployed', 'rolled_back', 'failed'] as const)(
    'gates a historical %s release once before a newer tag without repeating its deploy',
    async (outcome) => {
      await getDb().insert(selfDeployAttempt).values({
        tag: 'v0.31.0',
        mode: 'auto',
        outcome,
        reason: 'before short gates',
        commitBefore: SERVED,
        commitTarget: TARGET,
        endedAt: NOW,
      })
      const newer = 'd'.repeat(40)
      published.push({ tag: 'v0.32.0', sha: newer })
      history[newer + '>' + SERVED] = true
      // No ancestry read is needed for a terminal deploy or for the next pass's gate.
      const compared = vi.fn(async () => {})
      duringRead = compared
      const d = deps()
      expect(await pass('auto', d)).toEqual({ action: 'none', reason: 'pending' })
      expect(compared).not.toHaveBeenCalled()
      expect(d.launch).not.toHaveBeenCalled()
      expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: newer })
      expect(d.gate).toHaveBeenCalledTimes(2)
      expect(d.launch).toHaveBeenCalledOnce()
      expect(d.launch).toHaveBeenCalledWith(expect.objectContaining({ commit: newer }))
      expect(await rows()).toMatchObject([
        { outcome, commitTarget: TARGET },
        { outcome: 'gate_passed', commitTarget: TARGET },
        { outcome: 'gate_passed', commitTarget: newer },
        { outcome: 'deploying', commitTarget: newer },
      ])
    },
  )

  it('keeps an old attempt whose unit still runs or whose result cannot be read, and fails one whose unit is gone', async () => {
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
    expect((await rows()).at(-1)).toMatchObject({ outcome: 'deploying' })
    await pass('auto', deps({ [resultPath(STATE, 1)]: { kind: 'error', error: 'EIO' } }, false))
    expect((await rows()).at(-1)).toMatchObject({ outcome: 'deploying' })
    const d = deps({}, false)
    await pass('auto', d)
    expect(await rows()).toMatchObject([
      { outcome: 'failed', reason: 'the deploy wrote no result and its unit is gone' },
      { outcome: 'gate_passed', commitTarget: TARGET },
    ])
    expect(d.launch).not.toHaveBeenCalled()
  })

  it.each(['rolled_back', 'deployed', 'blocked'] as const)(
    'keeps a settled %s result when the launcher reports a late error',
    async (outcome) => {
      const d = deps()
      const result = {
        outcome,
        reason: 'result from the deployment unit',
        commitAfter: outcome === 'deployed' ? TARGET : SERVED,
        migrated: false,
        backup: null,
        drain: 'workers drained',
      }
      d.launch.mockImplementationOnce(async () => {
        await pass('off', deps({ [resultPath(STATE, 2)]: { kind: 'result', result } }))
        throw new Error('lost the systemd reply')
      })
      await pass('auto', d)
      expect((await rows())[1]).toMatchObject({
        outcome,
        reason: result.reason,
        commitAfter: result.commitAfter,
      })
      const next = deps()
      await pass('auto', next)
      expect(next.launch).toHaveBeenCalledTimes(outcome === 'blocked' ? 1 : 0)
    },
  )

  it('records a deploy that could not start as failed', async () => {
    const d = deps()
    d.launch.mockRejectedValueOnce(new Error('systemd-run: no user bus'))
    await pass('auto', d)
    expect((await rows()).at(-1)).toMatchObject({
      outcome: 'failed',
      reason: 'the deploy could not start: systemd-run: no user bus',
    })
  })
})
