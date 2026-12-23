import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RateLimited } from '../github/rate-limit'
import { asc, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, releaseCheckRound, selfDeployAttempt, task, type TaskStage } from '../db/schema'
import * as providers from '../factory/sandbox-provider'
import { DeployHeld, enterRunStage } from '../factory/stages'

import { GATE_MS, stagingGate } from '../release-check/gate'
import { nextGate } from './decide'
import { createGithubApi, MissingCommit } from '../github/pulls'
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
/** Runs while the pass asks GitHub, before claiming the gate. */
let duringRead: (() => Promise<void>) | undefined

beforeEach(async () => {
  await getPool().query(
    'truncate table self_deploy_attempt, release_check_finding, release_check_journey, release_check_round, stage_event, task, ingress restart identity cascade',
  )
  await getPool().query("delete from setting where key='self-deploy:discovery:o/factory'")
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

  it('retains releases published during a gate and selects the newest passing descendant', async () => {
    const d = deps()
    const gated: string[] = []
    d.gate = async ({ tag }, progress) => {
      gated.push(tag)
      await progress('health passed')
      if (gated.length === 1) {
        published.push(
          ...['d', 'e', 'f'].map((letter, i) => ({
            tag: 'v' + (i + 2),
            at: `2026-12-22T1${i}:00:00Z`,
            sha: letter.repeat(40),
          })),
        )
        history['d'.repeat(40) + '>' + SERVED] = true
        history['e'.repeat(40) + '>' + SERVED] = false
        history[SERVED + '>' + 'e'.repeat(40)] = false
        history['f'.repeat(40) + '>' + SERVED] = true
        expect((await pass('auto', d)).action).toBe('none')
      }
      return { ok: tag !== 'v4', reason: tag }
    }
    for (let n = 0; n < 4; n++) await pass('trial', d)
    expect(gated).toEqual(['v0.31.0', 'v2', 'v3', 'v4'])
    await Promise.all([pass('auto', d), pass('auto', d)])
    expect(d.launch).toHaveBeenCalledOnce()
    expect(d.launch).toHaveBeenCalledWith(expect.objectContaining({ tag: 'v2' }))
    expect((await rows()).filter((r) => r.outcome === 'gate_step')).toHaveLength(4)
  })
  it('deploys a gate winner without waiting for a release published during the gate', async () => {
    const d = deps()
    d.gate = async () => {
      published.push({ tag: 'v2', at: '2026-12-22T10:00:00Z', sha: OLDER })
      return { ok: true, reason: 'passed' }
    }
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(d.launch).toHaveBeenCalledOnce()
  })

  it.each(['deleted', 'served alias'])(
    'keeps an earlier passing descendant behind a newer %s',
    async (kind) => {
      await pass('trial')
      published.push({ tag: 'v2', at: '2026-12-22T10:00:00Z', sha: SERVED })
      const changed = {
        ...source,
        commitOf: async (repo: string, tag: string) => {
          if (tag === 'v2' && kind === 'deleted') throw new Error('deleted')
          return source.commitOf(repo, tag)
        },
      }
      const env = { mode: 'auto' as const, served: SERVED, stateDir: STATE }
      const facts = await deployFacts(getDb(), changed, REPO, env)
      expect(facts.releases).toContainEqual(
        expect.objectContaining({ tag: 'v0.31.0', passed: TARGET }),
      )
      const d = deps()
      expect(await selfDeployPass(getDb(), changed, REPO, env, d)).toMatchObject({
        action: 'deploy',
        commit: TARGET,
      })
      expect(d.launch).toHaveBeenCalledOnce()
      expect(d.gate).not.toHaveBeenCalled()
    },
  )
  it('holds newer gates behind a transient tag failure and retries in publication order', async () => {
    published.push({ tag: 'v2', at: '2026-12-22T10:00:00Z', sha: OLDER })
    history[OLDER + '>' + SERVED] = true
    const env = { mode: 'trial' as const, served: SERVED, stateDir: STATE }
    const d = deps()
    let unavailable = true
    const changed = {
      ...source,
      commitOf: async (repo: string, tag: string) => {
        if (unavailable && tag === published[0].tag) throw new Error('GitHub answered 502')
        return source.commitOf(repo, tag)
      },
    }
    const run = () => selfDeployPass(getDb(), changed, REPO, env, d)
    expect(nextGate(await deployFacts(getDb(), changed, REPO, env))).toBeUndefined()
    await run()
    expect(d.gate).not.toHaveBeenCalled()
    await Promise.all([run(), run()])
    expect(await rows()).toMatchObject([
      { tag: 'v0.31.0', outcome: 'blocked', reason: expect.stringMatching(/resolve/) },
    ])
    unavailable = false
    await run()
    await run()
    expect(vi.mocked(d.gate!).mock.calls.map(([r]) => r.tag)).toEqual(['v0.31.0', 'v2'])
  })
  it('lets older gates proceed up to a transient failure during a gate', async () => {
    const env = { mode: 'trial' as const, served: SERVED, stateDir: STATE }
    const d = deps()
    const gated: string[] = []
    d.gate = async ({ tag }) => {
      gated.push(tag)
      if (gated.length === 1)
        published.push(
          { tag: 'v2', at: '2026-12-22T10:00:00Z', sha: OLDER },
          { tag: 'v3', at: '2026-12-22T11:00:00Z', sha: 'd'.repeat(40) },
        )
      return { ok: true, reason: 'passed' }
    }
    const changed = {
      ...source,
      commitOf: async (repo: string, tag: string) => {
        if (tag === 'v2') throw new Error('connection reset')
        return source.commitOf(repo, tag)
      },
    }
    await selfDeployPass(getDb(), changed, REPO, env, d)
    await selfDeployPass(getDb(), changed, REPO, env, d)
    expect(gated).toEqual(['v0.31.0'])
    await pass('trial', d)
    await pass('trial', d)
    expect(gated).toEqual(['v0.31.0', 'v2', 'v3'])
  })
  it('skips a confirmed missing tag without blocking the next gate', async () => {
    published.push({ tag: 'v2', at: '2026-12-22T10:00:00Z', sha: OLDER })
    const api = createGithubApi(async () => new Response('{}', { status: 404 }))
    const changed = {
      ...source,
      commitOf: (repo: string, tag: string) =>
        tag === 'v2' ? source.commitOf(repo, tag) : api.commitOf(repo, 'test', tag),
    }
    const env = { mode: 'trial' as const, served: SERVED, stateDir: STATE }
    const d = deps()
    await selfDeployPass(getDb(), changed, REPO, env, d)
    expect(d.gate).toHaveBeenCalledWith(
      expect.objectContaining({ tag: 'v2' }),
      expect.any(Function),
    )
  })
  it('does not use a newer strict ancestor as a publication boundary on first activation', async () => {
    published.push({ tag: 'v2', at: '2026-12-22T10:00:00Z', sha: OLDER })
    history[OLDER + '>' + SERVED] = false
    history[SERVED + '>' + OLDER] = true
    const facts = await deployFacts(getDb(), source, REPO, { mode: 'auto', served: SERVED })
    expect(nextGate(facts)?.commit).toBe(TARGET)
    const d = deps()
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(d.launch).toHaveBeenCalledOnce()
  })
  it('propagates a rate limit while resolving releases', async () => {
    const limited = new RateLimited(403, 'core', NOW, 'limit')
    const changed = {
      ...source,
      commitOf: async () => {
        throw limited
      },
    }
    await expect(
      deployFacts(getDb(), changed, REPO, { mode: 'auto', served: SERVED }),
    ).rejects.toBe(limited)
  })
  it('remembers the publication baseline when both the served tag and first gated release disappear', async () => {
    published.unshift({ tag: 'base', at: '2026-12-21T02:00:00Z', sha: SERVED })
    await pass('trial')
    published = [
      { tag: 'old', at: '2026-12-20T01:00:00Z', sha: OLDER },
      { tag: 'new', at: '2026-12-23T01:00:00Z', sha: TARGET },
    ]
    const d = deps()
    await pass('trial', d)
    expect(d.gate).toHaveBeenCalledWith(
      expect.objectContaining({ tag: 'new' }),
      expect.any(Function),
    )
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
  it('continues a bounded scan across cron passes and gates the oldest publication first', async () => {
    const d = deps()
    const calls: number[] = []
    const releases = Array.from({ length: 105 }, (_, i) => ({
      tag: 'v' + (105 - i),
      publishedAt: new Date(+NOW - i * 1000),
    }))
    const paged: DeploySource = {
      ...source,
      releases: async (_repo, page = 1) => {
        calls.push(page)
        return { releases: releases.slice((page - 1) * 100, page * 100), more: page === 1 }
      },
      commitOf: async (_, tag) => (tag === 'v1' ? SERVED : TARGET),
    }
    const run = () =>
      selfDeployPass(getDb(), paged, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
    for (let i = 0; i < 20 && !d.launch.mock.calls.length; i++) await run()
    expect(calls).toContain(2)
    expect(d.launch).toHaveBeenCalledWith(expect.objectContaining({ tag: 'v2' }))
    expect(d.gate).toHaveBeenCalledOnce()
  })
  it('makes bounded progress without an exact served tag and does not rescan the ancestors', async () => {
    published = Array.from({ length: 36 }, (_, i) => ({
      tag: 'old' + i,
      sha: OLDER,
      at: new Date(+NOW - i * 1000).toISOString(),
    }))
    history[OLDER + '>' + SERVED] = false
    history[SERVED + '>' + OLDER] = true
    const lookup = vi.fn(source.commitOf)
    const d = deps()
    const run = () =>
      selfDeployPass(
        getDb(),
        { ...source, commitOf: lookup },
        REPO,
        { mode: 'auto', served: SERVED, stateDir: STATE },
        d,
      )
    for (let i = 0; i < 5; i++) {
      lookup.mockClear()
      await run()
      expect(lookup.mock.calls.length).toBeLessThan(25)
    }
    expect(lookup.mock.calls.length).toBeLessThan(2)
    expect(d.gate).not.toHaveBeenCalled()
    published.push({ tag: 'new', sha: TARGET, at: new Date(+NOW + 1).toISOString() })
    expect(await run()).toMatchObject({ action: 'deploy', tag: 'new' })
  })
  it('does not spend an unbounded number of lookups on a backlog before admitting the oldest gate', async () => {
    await pass('trial')
    published.push(
      ...Array.from({ length: 150 }, (_, i) => ({
        tag: 'later' + i,
        sha: OLDER,
        at: new Date(+NOW + i * 1000).toISOString(),
      })),
    )
    const lookup = vi.fn(source.commitOf)
    const d = deps()
    await selfDeployPass(
      getDb(),
      { ...source, commitOf: lookup },
      REPO,
      { mode: 'trial', served: SERVED, stateDir: STATE },
      d,
    )
    expect(lookup.mock.calls.length).toBeLessThan(25)
    expect(d.gate).toHaveBeenCalledWith(
      expect.objectContaining({ tag: 'later0' }),
      expect.any(Function),
    )
  })
  it('deploys the passed gate while paging through a burst of newer pending releases', async () => {
    const d = deps()
    let more = false
    d.gate = async () => {
      more = true
      return { ok: true, reason: 'passed' }
    }
    const burst: DeploySource = {
      ...source,
      releases: async () =>
        more
          ? {
              releases: Array.from({ length: 100 }, (_, i) => ({
                tag: 'later' + i,
                publishedAt: new Date(+NOW + i * 1000),
              })),
              more: true,
            }
          : source.releases(REPO, 1),
    }
    expect(
      await selfDeployPass(
        getDb(),
        burst,
        REPO,
        { mode: 'auto', served: SERVED, stateDir: STATE },
        d,
      ),
    ).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(d.launch).toHaveBeenCalledOnce()
  })
  it.each([2, 4])(
    'keeps a descendant behind both a served alias and an ancestor with page size %i',
    async (size) => {
      published.unshift({ tag: 'original', at: '2026-12-22T08:00:00Z', sha: SERVED })
      published.push(
        { tag: 'ancestor', at: '2026-12-22T10:00:00Z', sha: OLDER },
        { tag: 'alias', at: NOW.toISOString(), sha: SERVED },
      )
      history[OLDER + '>' + SERVED] = false
      history[SERVED + '>' + OLDER] = true
      const paged: DeploySource = {
        ...source,
        releases: async (_repo, page) => {
          const all = [...published]
            .reverse()
            .map((r) => ({ tag: r.tag, publishedAt: new Date(r.at) }))
          return {
            releases: all.slice((page - 1) * size, page * size),
            more: page * size < all.length,
          }
        },
      }
      const d = deps()
      for (let i = 0; i < 4 && !d.launch.mock.calls.length; i++)
        await selfDeployPass(
          getDb(),
          paged,
          REPO,
          { mode: 'auto', served: SERVED, stateDir: STATE },
          d,
        )
      expect(d.launch).toHaveBeenCalledWith(expect.objectContaining({ commit: TARGET }))
      d.read = () => ({
        kind: 'result',
        result: {
          outcome: 'deployed',
          commitAfter: TARGET,
          backup: null,
          migrated: false,
          reason: 'healthy',
        },
      })
      for (let i = 0; i < 3; i++)
        await selfDeployPass(
          getDb(),
          paged,
          REPO,
          { mode: 'auto', served: TARGET, stateDir: STATE },
          d,
        )
      expect(d.gate).toHaveBeenCalledOnce()
    },
  )

  it('rechecks exclusions even when the activation scan initially found only historical releases', async () => {
    published = Array.from({ length: 13 }, (_, i) => ({
      tag: 'v' + i,
      at: new Date(+NOW + i * 1000).toISOString(),
      sha: i === 12 ? SERVED : OLDER,
    }))
    history[OLDER + '>' + SERVED] = false
    history[SERVED + '>' + OLDER] = true
    const d = deps()
    const offline = async () => {
      throw new Error('offline')
    }
    const run = () =>
      selfDeployPass(
        getDb(),
        { ...source, tagSnapshot: offline, githubTags: offline },
        REPO,
        { mode: 'auto', served: SERVED, stateDir: STATE },
        d,
      )
    await run()
    published[1].sha = TARGET
    for (let i = 0; i < 5 && !d.launch.mock.calls.length; i++) await run()
    expect(d.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tag: 'v1' }))
    expect((await rows())[0].publicationBaseline).toEqual(new Date(published[1].at))
  })

  it('rechecks an excluded alias between the first gate and the next publication', async () => {
    published.push({ tag: 'alias', sha: SERVED, at: NOW.toISOString() })
    const d = deps()
    await pass('trial', d)
    published[1].sha = OLDER
    history[OLDER + '>' + SERVED] = true
    published.push({ tag: 'later', sha: TARGET, at: new Date(+NOW + 1000).toISOString() })
    await pass('trial', d)
    expect(vi.mocked(d.gate!).mock.calls.map(([release]) => release.tag)).toEqual([
      'v0.31.0',
      'alias',
    ])
  })

  it('does not retire a tag just because an earlier pass recorded it as current', async () => {
    published[0].sha = SERVED
    const d = deps()
    await pass('auto', d)
    expect(await rows()).toMatchObject([{ outcome: 'current' }])
    published[0].sha = TARGET
    published.push({ tag: 'later', sha: OLDER, at: NOW.toISOString() })
    history[OLDER + '>' + SERVED] = true
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(d.gate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ commit: TARGET }),
      expect.any(Function),
    )
  })

  it.each(['served', 'ancestor', 'offline', 'paged', 'missing first'])(
    'revalidates the first exclusion before advancing the activation baseline (%s)',
    async (kind) => {
      published = Array.from({ length: 13 }, (_, i) => ({
        tag: 'v' + i,
        at: new Date(+NOW + i * 1000).toISOString(),
        sha: i === 0 ? OLDER : TARGET,
      }))
      published[1].sha = kind === 'ancestor' ? OLDER : SERVED
      history[OLDER + '>' + SERVED] = false
      history[SERVED + '>' + OLDER] = true
      const changed: DeploySource = {
        ...source,
        commitOf: async (repo, tag) => {
          if (kind === 'missing first' && tag === 'v0') throw new MissingCommit()
          return source.commitOf(repo, tag)
        },
        releases: async (repo, page) => {
          const all = await source.releases(repo, page)
          if (kind !== 'paged' || !Array.isArray(all)) return all
          return { releases: all.slice((page - 1) * 12, page * 12), more: page === 1 }
        },
        tagSnapshot: async () => {
          if (kind === 'offline' || kind === 'missing first') throw new Error('offline')
          return new Map(published.map((r) => [r.tag, r.sha]))
        },
      }
      const d = deps()
      const run = () =>
        selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
      await run()
      expect(d.gate).not.toHaveBeenCalled()
      published[1].sha = TARGET
      expect(await run()).toMatchObject({ action: 'deploy', tag: 'v1' })
      expect(d.gate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ tag: 'v1' }),
        expect.any(Function),
      )
      expect((await rows())[0].publicationBaseline).toEqual(
        new Date(published[kind === 'missing first' ? 0 : 1].at),
      )
    },
  )

  async function backlog(count: number, passed: boolean) {
    const entries = Array.from({ length: count }, (_, i) => ({
      tag: 'prior' + i,
      at: new Date(+NOW - 86400000 + i * 1000).toISOString(),
      sha: i.toString(16).padStart(40, '0'),
    }))
    published.unshift(...entries)
    await getDb()
      .insert(selfDeployAttempt)
      .values(
        (passed ? entries : [{ tag: 'base', sha: SERVED }]).map((r) => ({
          tag: r.tag,
          commitTarget: r.sha,
          mode: 'auto' as const,
          reason: 'prior',
          outcome: passed ? ('gate_passed' as const) : ('current' as const),
          publicationBaseline: new Date(entries[0].at),
        })),
      )
  }
  it.each(['failed', 'passed'])(
    'keeps an initially missing publication when the next gate %s',
    async (result) => {
      const first = published[0]
      published.push({ tag: 'v2', at: NOW.toISOString(), sha: OLDER })
      const d = deps()
      const gated: string[] = []
      d.gate = async ({ tag }) => {
        gated.push(tag)
        return { ok: result === 'passed', reason: result }
      }
      const missing: DeploySource = {
        ...source,
        commitOf: async (repo, tag) => {
          if (tag === first.tag) throw new MissingCommit()
          return source.commitOf(repo, tag)
        },
      }
      await selfDeployPass(
        getDb(),
        missing,
        REPO,
        { mode: 'trial', served: SERVED, stateDir: STATE },
        d,
      )
      expect(gated).toEqual(['v2'])
      published.push({ tag: 'v3', at: new Date(+NOW + 1000).toISOString(), sha: 'd'.repeat(40) })
      expect((await rows())[0].publicationBaseline).toEqual(new Date(first.at))
      await pass('trial', d)
      expect(gated).toEqual(['v2', first.tag])
    },
  )
  it.each(['missing', 'moved', 'served', 'unreadable', 'comparison', 'rate limit'])(
    'rechecks a newer passed tag after a bounded sweep (%s)',
    async (failure) => {
      await backlog(7, true)
      published.pop()
      const newest = published[6]
      let recovered = false
      const limited = new RateLimited(403, 'core', NOW, 'limit')
      const changed: DeploySource = {
        ...source,
        commitOf: async (repo, tag) => {
          if (!recovered && tag === newest.tag) {
            if (failure === 'moved') return OLDER
            if (failure === 'served') return SERVED
            if (failure === 'unreadable') throw new Error('offline')
            if (failure !== 'comparison') throw new MissingCommit()
          }
          if (!recovered && tag === 'prior4' && failure === 'rate limit') throw limited
          return source.commitOf(repo, tag)
        },
        contains: async (_, sha) => {
          if (!recovered && sha === newest.sha) throw new Error('comparison unavailable')
          return sha === newest.sha || sha === published[0].sha
        },
      }
      const d = deps()
      const run = () =>
        selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
      if (failure === 'rate limit') await expect(run()).rejects.toBe(limited)
      else await run()
      expect(d.launch).not.toHaveBeenCalled()
      recovered = true
      expect(await run()).toMatchObject({ action: 'deploy', tag: newest.tag, commit: newest.sha })
      expect(d.launch).toHaveBeenCalledOnce()
    },
  )
  it.each([true, false])(
    'checks a large deferred set in one live snapshot before choosing an older release (recovered %s)',
    async (recovered) => {
      await backlog(25, true)
      published.pop()
      const d = deps()
      const newest = published.at(-1)!
      const oldest = published[0]
      let first = true
      const snapshot = vi.fn(
        async () => new Map((recovered ? [newest, oldest] : [oldest]).map((r) => [r.tag, r.sha])),
      )
      const lookup = vi.fn(async (repo: string, tag: string) => {
        if (tag !== oldest.tag && (first || !recovered || tag !== newest.tag))
          throw new MissingCommit()
        return source.commitOf(repo, tag)
      })
      const changed = {
        ...source,
        commitOf: lookup,
        contains: async () => true,
        tagSnapshot: snapshot,
      }
      for (let i = 0; i < 8 && !d.launch.mock.calls.length; i++) {
        lookup.mockClear()
        await selfDeployPass(
          getDb(),
          changed,
          REPO,
          { mode: 'auto', served: SERVED, stateDir: STATE },
          d,
        )
        expect(lookup.mock.calls.length).toBeLessThan(14)
        first = false
      }
      expect(snapshot).toHaveBeenCalledOnce()
      expect(d.launch).toHaveBeenCalledWith(
        expect.objectContaining({ tag: recovered ? newest.tag : oldest.tag }),
      )
    },
  )
  it.each([true, false])(
    'checks for restored earlier publications when resuming an interrupted pending scan (listing available %s)',
    async (available) => {
      await backlog(2, false)
      let resumed = false
      const limit = new RateLimited(403, 'core', NOW, 'limit')
      const changed: DeploySource = {
        ...source,
        tagSnapshot: async () => {
          if (!available) throw new Error('listing unavailable')
          return new Map(published.map((r) => [r.tag, r.sha]))
        },
        commitOf: async (repo, tag) => {
          if (!resumed && tag === 'prior0') throw new MissingCommit()
          if (!resumed && tag === 'prior1') throw limit
          return source.commitOf(repo, tag)
        },
      }
      const d = deps()
      const run = () =>
        selfDeployPass(
          getDb(),
          changed,
          REPO,
          { mode: 'trial', served: SERVED, stateDir: STATE },
          d,
        )
      await expect(run()).rejects.toBe(limit)
      resumed = true
      await run()
      expect(d.gate).toHaveBeenCalledWith(
        expect.objectContaining({ tag: 'prior0' }),
        expect.any(Function),
      )
    },
  )
  it.each(['unchanged', 'offline', 'unavailable ref'])(
    'rechecks the newest passing release after an interrupted recheck (%s)',
    async (kind) => {
      await backlog(13, true)
      published.pop()
      const newest = published.at(-1)!
      let recovered = false
      const changed: DeploySource = {
        ...source,
        tagSnapshot: async () => {
          if (kind === 'offline') throw new Error('offline')
          return new Map(published.map((r) => [r.tag, r.sha]))
        },
        commitOf: async (repo, tag) => {
          if (!recovered && kind === 'unavailable ref' && tag === newest.tag)
            throw new Error('offline')
          return source.commitOf(repo, tag)
        },
        contains: async (_, sha) => {
          if (sha === published[0].sha || (recovered && sha === newest.sha)) return true
          throw new Error('comparison unavailable')
        },
      }
      const d = deps()
      const run = () =>
        selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
      for (let i = 0; i < 3; i++) await run()
      expect(d.launch).not.toHaveBeenCalled()
      recovered = true
      expect(await run()).toMatchObject({ action: 'deploy', tag: newest.tag, commit: newest.sha })
      expect(d.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tag: newest.tag }))
    },
  )

  it.each(['missing', 'served', 'no listing', 'unchanged listing', 'bulk recovery'])(
    'rechecks a restored publication before gating a later tag (%s)',
    async (kind) => {
      await backlog(19, false)
      const oldest = published[0]
      let restored = false
      const changed: DeploySource = {
        ...source,
        tagSnapshot:
          kind === 'no listing'
            ? undefined
            : async () => {
                if (kind === 'unchanged listing')
                  return new Map(published.map((r) => [r.tag, r.sha]))
                throw new Error('offline')
              },
        githubTags:
          kind === 'bulk recovery'
            ? async () => new Map(restored ? [[oldest.tag, oldest.sha]] : [])
            : undefined,
        commitOf: async (repo, tag) => {
          if (!tag.startsWith('prior') || (restored && tag === oldest.tag))
            return source.commitOf(repo, tag)
          if (kind === 'served') return SERVED
          throw new MissingCommit()
        },
        contains: async () => true,
      }
      const d = deps()
      const run = () =>
        selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
      await run()
      await run()
      expect(d.gate).not.toHaveBeenCalled()
      restored = true
      await run()
      expect(d.gate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ tag: oldest.tag, commit: oldest.sha }),
        expect.any(Function),
      )
      expect(d.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tag: oldest.tag }))
    },
  )

  it('preserves gate order across a rate limit and a failed bulk tag read', async () => {
    await backlog(19, false)
    const oldest = published[0]
    const limit = new RateLimited(403, 'core', NOW, 'limit')
    let restored = false
    const changed: DeploySource = {
      ...source,
      tagSnapshot: async () => {
        throw new Error('offline')
      },
      githubTags: async () => {
        if (!restored) throw limit
        throw new Error('incomplete catalogue')
      },
      commitOf: async (repo, tag) => {
        if (tag.startsWith('prior') && (!restored || tag !== oldest.tag)) throw new MissingCommit()
        return source.commitOf(repo, tag)
      },
      contains: async () => true,
    }
    const d = deps()
    const run = () =>
      selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
    await run()
    await expect(run()).rejects.toBe(limit)
    expect(d.gate).not.toHaveBeenCalled()
    restored = true
    expect(await run()).toMatchObject({ action: 'deploy', tag: oldest.tag })
  })

  it.each([true, false])(
    'reaches a recovered seventh deferred tag with snapshot available %s',
    async (available) => {
      await backlog(13, true)
      published.pop()
      const d = deps()
      const recovered = published[6]
      let ready = false
      const changed: DeploySource = {
        ...source,
        tagSnapshot: async () => {
          if (!available) throw new Error('offline')
          return new Map(published.map((r) => [r.tag, r.sha]))
        },
        contains: async (_, sha) => {
          if (sha === published[0].sha || (ready && sha === recovered.sha)) return true
          throw new Error('comparison unavailable')
        },
      }
      const run = () =>
        selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
      await run()
      await run()
      ready = true
      for (let n = 0; n < 5 && !d.launch.mock.calls.length; n++) await run()
      expect(d.launch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ tag: recovered.tag, commit: recovered.sha }),
      )
    },
  )

  it.each(['missing', 'served'])(
    'advances past several batches of %s tags when the snapshot fails',
    async (kind) => {
      await backlog(19, false)
      const d = deps()
      const changed: DeploySource = {
        ...source,
        tagSnapshot: async () => {
          throw new Error('offline')
        },
        commitOf: async (repo, tag) => {
          if (!tag.startsWith('prior')) return source.commitOf(repo, tag)
          if (kind === 'served') return SERVED
          throw new MissingCommit()
        },
      }
      for (let n = 0; n < 8 && !d.launch.mock.calls.length; n++)
        await selfDeployPass(
          getDb(),
          changed,
          REPO,
          { mode: 'auto', served: SERVED, stateDir: STATE },
          d,
        )
      expect(d.gate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ commit: TARGET }),
        expect.any(Function),
      )
      expect(d.launch).toHaveBeenCalledOnce()
    },
  )

  it.each([true, false])(
    'honors restored tags when the listing recovers mid-sweep (passed %s)',
    async (passed) => {
      await backlog(19, passed)
      if (passed) published.pop()
      const restored = passed ? published.at(-1)! : published[0]
      let live = false
      const changed: DeploySource = {
        ...source,
        tagSnapshot: async () => {
          if (!live) throw new Error('offline')
          return new Map(
            published
              .filter(
                (r) => r === restored || r === published.at(-1) || (passed && r === published[0]),
              )
              .map((r) => [r.tag, r.sha]),
          )
        },
        commitOf: async (repo, tag) => {
          if ((live && tag === restored.tag) || (passed ? tag === 'prior0' : tag === 'v0.31.0'))
            return source.commitOf(repo, tag)
          throw new MissingCommit()
        },
        contains: async () => true,
      }
      const d = deps()
      const run = () =>
        selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
      for (let i = 0; i < (passed ? 4 : 2); i++) await run()
      expect(d.launch).not.toHaveBeenCalled()
      live = true
      await run()
      expect(d.launch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ tag: restored.tag }),
      )
    },
  )
  it.each(['served', 'missing', 'comparison', 'moved'])(
    'bounds every pass and reaches a winner with both listings offline (%s)',
    async (kind) => {
      const passed = kind === 'comparison' || kind === 'moved'
      await backlog(41, passed)
      if (passed) published.pop()
      const winner = passed ? published[0] : published.at(-1)!
      const offline = async () => {
        throw new Error('offline')
      }
      const lookup = vi.fn(async (repo: string, tag: string) => {
        if (tag === winner.tag || kind === 'comparison') return source.commitOf(repo, tag)
        if (kind === 'missing') throw new MissingCommit()
        return kind === 'moved' ? OLDER : SERVED
      })
      const compare = vi.fn(async (_: string, sha: string) => {
        if (sha === winner.sha) return true
        throw new Error('comparison unavailable')
      })
      const d = deps()
      for (let i = 0; i < 24 && !d.launch.mock.calls.length; i++) {
        lookup.mockClear()
        compare.mockClear()
        await selfDeployPass(
          getDb(),
          {
            ...source,
            tagSnapshot: offline,
            githubTags: offline,
            commitOf: lookup,
            contains: compare,
          },
          REPO,
          { mode: 'auto', served: SERVED, stateDir: STATE },
          d,
        )
        expect(lookup.mock.calls.length).toBeLessThanOrEqual(17)
        expect(lookup.mock.calls.length + compare.mock.calls.length).toBeLessThan(30)
      }
      expect(d.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tag: winner.tag }))
    },
  )

  it.each([true, false])(
    'advances under repeated individual read limits with both listings offline (passed %s)',
    async (passed) => {
      await backlog(25, passed)
      if (passed) published.pop()
      const winner = passed ? published[0] : published.at(-1)!
      const d = deps()
      const offline = async () => {
        throw new Error('offline')
      }
      const limit = new RateLimited(403, 'core', NOW, 'limit')
      let reads = 0
      const changed: DeploySource = {
        ...source,
        tagSnapshot: offline,
        githubTags: offline,
        contains: async () => true,
        commitOf: async (repo, tag) => {
          if (++reads > 4) throw limit
          if (tag !== winner.tag) throw new MissingCommit()
          return source.commitOf(repo, tag)
        },
      }
      for (let i = 0; i < 36 && !d.launch.mock.calls.length; i++) {
        reads = 0
        try {
          await selfDeployPass(
            getDb(),
            changed,
            REPO,
            { mode: 'auto', served: SERVED, stateDir: STATE },
            d,
          )
        } catch (error) {
          expect(error).toBe(limit)
        }
      }
      expect(d.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tag: winner.tag }))
    },
  )

  it('refreshes a previously inspected ref when the recovered listing narrows the contenders', async () => {
    await backlog(19, false)
    let restored = false
    const d = deps()
    const changed: DeploySource = {
      ...source,
      tagSnapshot: async () => {
        if (!restored) throw new Error('offline')
        return new Map([published[0], published[7], published.at(-1)!].map((r) => [r.tag, r.sha]))
      },
      commitOf: async (repo, tag) => {
        if (!tag.startsWith('prior') || (restored && tag === 'prior7'))
          return source.commitOf(repo, tag)
        throw new MissingCommit()
      },
      contains: async () => true,
    }
    const run = () =>
      selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
    await run()
    await run()
    restored = true
    await run()
    expect(d.gate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tag: 'prior7' }),
      expect.any(Function),
    )
  })

  it('bounds individual lookups when a snapshot disagrees with missing refs', async () => {
    await backlog(41, false)
    const d = deps()
    const lookup = vi.fn(async (repo: string, tag: string) => {
      if (tag.startsWith('prior')) throw new MissingCommit()
      return source.commitOf(repo, tag)
    })
    // The deployment remote still advertises removed refs. GitHub's tag
    // list and its individual commit endpoint both report them missing.
    const githubTags = vi.fn(async () => new Map([['v0.31.0', TARGET]]))
    const changed = {
      githubTags,
      ...source,
      commitOf: lookup,
      tagSnapshot: async () => new Map(published.map((r) => [r.tag, r.sha])),
    }
    for (let n = 0; n < 12 && !d.launch.mock.calls.length; n++) {
      lookup.mockClear()
      githubTags.mockClear()
      await selfDeployPass(
        getDb(),
        changed,
        REPO,
        { mode: 'auto', served: SERVED, stateDir: STATE },
        d,
      )
      expect(lookup.mock.calls.length).toBeLessThanOrEqual(17)
      expect(lookup.mock.calls.length + githubTags.mock.calls.length).toBeLessThanOrEqual(17)
    }
    expect(githubTags).toHaveBeenCalledOnce()
    expect(d.launch).toHaveBeenCalledOnce()
    expect(d.launch).toHaveBeenCalledWith(expect.objectContaining({ commit: TARGET }))
  })

  it('does not authorize an older release or starve new gates when the tag listing fails', async () => {
    await backlog(13, true)
    published.pop()
    const d = deps()
    const changed: DeploySource = {
      ...source,
      tagSnapshot: async () => {
        throw new Error('offline')
      },
      commitOf: async (repo, tag) => {
        if (tag !== 'prior0' && tag !== 'next') throw new MissingCommit()
        return source.commitOf(repo, tag)
      },
      contains: async () => true,
    }
    const run = () =>
      selfDeployPass(getDb(), changed, REPO, { mode: 'auto', served: SERVED, stateDir: STATE }, d)
    await run()
    await run()
    published.push({ tag: 'next', at: NOW.toISOString(), sha: TARGET })
    expect(await run()).toMatchObject({ action: 'deploy', tag: 'next' })
    expect(d.launch).toHaveBeenCalledOnce()
  })
  it('reconsiders a missing publication when its tag becomes available', async () => {
    await backlog(1, false)
    published.shift()
    const missing = {
      ...source,
      commitOf: async () => {
        throw new MissingCommit()
      },
    }
    const d = deps()
    await selfDeployPass(
      getDb(),
      missing,
      REPO,
      { mode: 'auto', served: SERVED, stateDir: STATE },
      d,
    )
    expect(d.gate).not.toHaveBeenCalled()
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
  })
  it('keeps completed missing-tag checks when the pending gate hits a rate limit', async () => {
    await backlog(3, true)
    const limited = new RateLimited(403, 'core', NOW, 'limit')
    let interrupted = false
    const lookup = vi.fn(async (repo: string, tag: string) => {
      if (tag.startsWith('prior')) throw new MissingCommit()
      if (!interrupted) {
        interrupted = true
        throw limited
      }
      return source.commitOf(repo, tag)
    })
    const run = () =>
      selfDeployPass(
        getDb(),
        { ...source, commitOf: lookup },
        REPO,
        { mode: 'auto', served: SERVED, stateDir: STATE },
        deps(),
      )
    await expect(run()).rejects.toBe(limited)
    lookup.mockClear()
    expect(await run()).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(lookup.mock.calls[0][1]).toBe('v0.31.0')
  })
  it('bounds passed candidate comparisons without starving a newer gate', async () => {
    await backlog(250, true)
    const changed = {
      ...source,
      commitOf: vi.fn(source.commitOf),
      contains: vi.fn(async (_repo: string, sha: string) => sha === TARGET),
    }
    const d = deps()
    expect(
      await selfDeployPass(
        getDb(),
        changed,
        REPO,
        { mode: 'auto', served: SERVED, stateDir: STATE },
        d,
      ),
    ).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(changed.commitOf.mock.calls.length + changed.contains.mock.calls.length).toBeLessThan(30)
  })
  it.each(['passed', 'missing', 'served'])(
    'resumes %s candidate resolution after rate limiting without repeating completed reads',
    async (kind) => {
      const passed = kind === 'passed'
      await backlog(34, passed)
      if (passed) {
        published.pop()
        history[published[0].sha + '>' + SERVED] = true
      }
      const limit = new RateLimited(403, 'core', NOW, 'limit')
      let interrupted = false
      const lookup = vi.fn(async (repo: string, tag: string) => {
        if (!passed && tag === 'prior2' && !interrupted) {
          interrupted = true
          throw limit
        }
        if (!passed && tag.startsWith('prior')) {
          if (kind === 'missing') throw new MissingCommit()
          return SERVED
        }
        return source.commitOf(repo, tag)
      })
      const compare = vi.fn(async (_repo: string, sha: string) => {
        if (passed && sha === published[31].sha && !interrupted) {
          interrupted = true
          throw limit
        }
        return passed ? sha === published[0].sha : sha === TARGET
      })
      // Revalidate completed lookups in one current GitHub listing.
      const githubTags = vi.fn(
        async () =>
          new Map(
            published.flatMap(({ tag, sha }) => {
              if (passed || !tag.startsWith('prior')) return [[tag, sha] as const]
              return kind === 'served' ? [[tag, SERVED] as const] : []
            }),
          ),
      )
      const d = deps()
      const run = () =>
        selfDeployPass(
          getDb(),
          { ...source, commitOf: lookup, contains: compare, githubTags },
          REPO,
          { mode: 'auto', served: SERVED, stateDir: STATE },
          d,
        )
      await expect(run()).rejects.toBe(limit)
      const completed = passed ? 'prior33' : 'prior0'
      for (let i = 0; i < 12 && !d.launch.mock.calls.length; i++) {
        lookup.mockClear()
        compare.mockClear()
        githubTags.mockClear()
        await run()
        expect(lookup.mock.calls.map(([, tag]) => tag)).not.toContain(completed)
        expect(lookup.mock.calls.length + compare.mock.calls.length).toBeLessThan(30)
        expect(
          lookup.mock.calls.length + compare.mock.calls.length + githubTags.mock.calls.length,
        ).toBeLessThan(30)
        if (!passed) expect(githubTags).toHaveBeenCalledOnce()
      }
      expect(d.launch).toHaveBeenCalledWith(
        expect.objectContaining({ tag: passed ? 'prior0' : 'v0.31.0' }),
      )
    },
  )
  it('keeps an earlier descendant behind a new alias of production at activation', async () => {
    published.push({ tag: 'alias', at: NOW.toISOString(), sha: SERVED })
    expect(await pass('auto')).toMatchObject({ action: 'deploy', commit: TARGET })
  })
  it('never anchors discovery to the oldest release while production identity is missing', async () => {
    published.unshift({ tag: 'history', at: new Date(+NOW - 86400000).toISOString(), sha: OLDER })
    history[OLDER + '>' + SERVED] = false
    history[SERVED + '>' + OLDER] = true
    const d = deps()
    await selfDeployPass(getDb(), source, REPO, { mode: 'auto', served: null, stateDir: STATE }, d)
    expect(d.gate).not.toHaveBeenCalled()
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
  })
  it('persists completed lookups before a rate limit and resumes at the interrupted tag', async () => {
    published.push({ tag: 'later', at: NOW.toISOString(), sha: OLDER })
    history[OLDER + '>' + SERVED] = false
    history[SERVED + '>' + OLDER] = true
    const limited = new RateLimited(403, 'core', NOW, 'limit')
    const lookup = vi
      .fn(source.commitOf)
      .mockResolvedValueOnce(OLDER)
      .mockRejectedValueOnce(limited)
    const d = deps()
    const run = () =>
      selfDeployPass(
        getDb(),
        { ...source, commitOf: lookup },
        REPO,
        { mode: 'auto', served: SERVED, stateDir: STATE },
        d,
      )
    await expect(run()).rejects.toBe(limited)
    lookup.mockClear()
    expect(await run()).toMatchObject({ action: 'deploy', commit: TARGET })
    expect(lookup.mock.calls.some(([, tag]) => tag === 'later')).toBe(false)
  })
  it('does not gate the old production tag after restarting on a newer release', async () => {
    published.unshift({ tag: 'base', at: '2026-12-20T00:00:00Z', sha: SERVED })
    const d = deps()
    expect(await pass('auto', d)).toMatchObject({ action: 'deploy', commit: TARGET })
    d.read = () => ({
      kind: 'result',
      result: {
        outcome: 'deployed',
        commitAfter: TARGET,
        backup: null,
        migrated: false,
        reason: 'healthy',
      },
    })
    await selfDeployPass(
      getDb(),
      source,
      REPO,
      { mode: 'auto', served: TARGET, stateDir: STATE },
      d,
    )
    expect(d.gate).toHaveBeenCalledOnce()
    expect(d.launch).toHaveBeenCalledOnce()
  })
  it('does not forget an intervening release first listed after a newer publication', async () => {
    await pass('trial')
    published.push({ tag: 'later', at: '2026-12-23T00:00:00Z', sha: OLDER })
    await pass('trial')
    published.push({ tag: 'middle', at: '2026-12-22T11:00:00Z', sha: 'd'.repeat(40) })
    const d = deps()
    await pass('trial', d)
    expect(d.gate).toHaveBeenCalledWith(
      expect.objectContaining({ tag: 'middle' }),
      expect.any(Function),
    )
  })
  it('bounds discovery when current and remembers the publication boundary before the first gate', async () => {
    published = Array.from({ length: 2100 }, (_, i) => ({
      tag: 'old' + i,
      sha: OLDER,
      at: new Date(+NOW - (i + 1) * 60000).toISOString(),
    }))
    published.push({ tag: 'current', sha: SERVED, at: NOW.toISOString() })
    history[OLDER + '>' + SERVED] = false
    history[SERVED + '>' + OLDER] = true
    const lookup = vi.fn(source.commitOf)
    const d = deps()
    const run = () =>
      selfDeployPass(
        getDb(),
        {
          ...source,
          commitOf: lookup,
          releases: async (_repo, page) => {
            const all = published
              .map((r) => ({ tag: r.tag, publishedAt: new Date(r.at) }))
              .reverse()
            return {
              releases: all.slice((page - 1) * 100, page * 100),
              more: page * 100 < all.length,
            }
          },
        },
        REPO,
        { mode: 'auto', served: SERVED, stateDir: STATE },
        d,
      )
    // A current tag cannot prove anything about the remaining pages.
    // Check every historical publication exactly once, in bounded passes.
    const seen = new Set<string>()
    while (seen.size < 2100) {
      await run()
      expect(lookup.mock.calls.length).toBeGreaterThan(0)
      expect(lookup.mock.calls.length).toBeLessThan(25)
      for (const [, tag] of lookup.mock.calls) {
        if (tag === 'current') continue
        expect(seen.has(tag)).toBe(false)
        seen.add(tag)
      }
      lookup.mockClear()
    }
    expect(d.gate).not.toHaveBeenCalled()
    await run()
    expect(lookup.mock.calls.length).toBeLessThan(25)
    expect((await rows()).some((r) => r.publicationBaseline)).toBe(true)
    expect(await rows()).toMatchObject([
      { outcome: 'current', tag: 'current', commitTarget: SERVED },
    ])
    lookup.mockClear()
    await run()
    expect(lookup).not.toHaveBeenCalled()
    published.pop()
    await run()
    expect(lookup).not.toHaveBeenCalled()
    published.push({ tag: 'next', sha: TARGET, at: new Date(+NOW + 1).toISOString() })
    expect(await run()).toMatchObject({ action: 'deploy', tag: 'next' })
  })
  it('never gates older history, a pre-release or the served tag', async () => {
    published.unshift(
      { tag: 'old', at: '2026-12-20T01:00:00Z', sha: OLDER },
      { tag: 'base', at: '2026-12-21T02:00:00Z', sha: SERVED },
    )
    history[OLDER + '>' + SERVED] = false
    history[SERVED + '>' + OLDER] = true
    published.push({ tag: 'pre/build', at: '2026-12-23T00:00:00Z', sha: OLDER })
    const d = deps()
    await pass('trial', d)
    await pass('trial', d)
    expect(d.gate).toHaveBeenCalledOnce()
    expect(d.gate).toHaveBeenCalledWith(
      expect.objectContaining({ commit: TARGET }),
      expect.any(Function),
    )
  })
  it('does not deploy a release whose history diverged from, or is behind, the served commit', async () => {
    history[TARGET + '>' + SERVED] = false
    history[SERVED + '>' + TARGET] = false
    const d = deps()
    await pass('auto', d)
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
    await pass('auto', deps({}, false))
    expect((await rows()).at(-1)).toMatchObject({
      outcome: 'failed',
      reason: 'the deploy wrote no result and its unit is gone',
    })
  })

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
