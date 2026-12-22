import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  hostDeps,
  launchCommand,
  selfDeployPass,
  stillRunning,
  unitFor,
  type NewSelfDeployRow,
  type SelfDeployDeps,
  type SelfDeployRow,
  type SelfDeployStore,
} from './apply'
import type { SelfDeployFacts } from './decide'
import type { DeployPlan, DeployResult } from './deploy'

const SERVED = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const NOW = new Date('2026-12-22T12:00:00Z')

const passed = (over: Partial<SelfDeployFacts> = {}): SelfDeployFacts => ({
  releases: [{ tag: 'v1.2.0', sha: TARGET, round: 'passed' }],
  served: SERVED,
  servedIsAncestorOf: { [TARGET]: true },
  attempted: {},
  inFlight: null,
  busy: [],
  ...over,
})

/** The `self_deploy` table in memory, with its index of one attempt in flight. */
function memoryStore(rows: SelfDeployRow[] = []): SelfDeployStore & { rows: SelfDeployRow[] } {
  return {
    rows,
    latest: async () => rows.at(-1),
    started: async () => rows.filter((r) => r.outcome === 'started' && !r.endedAt),
    insert: async (row: NewSelfDeployRow) => {
      if (row.outcome === 'started' && rows.some((r) => r.outcome === 'started')) return undefined
      const id = rows.length + 1
      rows.push({ ...row, id, afterSha: null, createdAt: NOW, endedAt: null })
      return id
    },
    end: async (id, result, at) => {
      const row = rows.find((r) => r.id === id)!
      Object.assign(row, {
        outcome: result.outcome,
        afterSha: result.after,
        reason: result.reason,
        endedAt: at,
      })
    },
  }
}

function deps(
  facts: SelfDeployFacts,
  store = memoryStore(),
  results: Record<number, DeployResult> = {},
  running: boolean | null = false,
): SelfDeployDeps & { store: ReturnType<typeof memoryStore>; launched: DeployPlan[] } {
  const launched: DeployPlan[] = []
  return {
    store,
    launched,
    readFacts: async () => facts,
    readResult: (id) => results[id],
    unitRunning: async () => running,
    launch: async (plan) => {
      launched.push(plan)
    },
    planFor: (attemptId, d) => ({
      attemptId,
      repository: 'getloopscale/loopfactory',
      ...d,
      root: '/srv/factory',
      remote: 'origin',
      resultFile: `/state/${attemptId}.result.json`,
    }),
    now: () => NOW,
  }
}

describe('a self-deploy pass (#1188)', () => {
  it('does nothing in off', async () => {
    const d = deps(passed())
    expect(await selfDeployPass('off', d)).toEqual({ ended: [] })
    expect(d.store.rows).toEqual([])
  })

  it('in trial records that it would deploy a passed release, and deploys nothing', async () => {
    const d = deps(passed())
    await selfDeployPass('trial', d)
    expect(d.launched).toEqual([])
    expect(d.store.rows).toEqual([
      expect.objectContaining({
        tag: 'v1.2.0',
        sha: TARGET,
        beforeSha: SERVED,
        mode: 'trial',
        outcome: 'trial',
        reason: 'would deploy: v1.2.0 passed its dogfood round',
      }),
    ])
    // The next pass decides the same and records nothing more.
    await selfDeployPass('trial', d)
    expect(d.store.rows).toHaveLength(1)
  })

  it('records a held decision with its tag, the release commit, the commit served, its code and why', async () => {
    const d = deps(passed({ releases: [{ tag: 'v1.2.0', sha: TARGET, round: 'found' }] }))
    await selfDeployPass('auto', d)
    expect(d.launched).toEqual([])
    expect(d.store.rows).toEqual([
      expect.objectContaining({
        tag: 'v1.2.0',
        sha: TARGET,
        beforeSha: SERVED,
        afterSha: null,
        mode: 'auto',
        outcome: 'held',
        code: 'not_passed',
        reason: 'v1.2.0 is not deployed: its dogfood round found problems',
      }),
    ])
  })

  it('records how an attempt ended with the commit production was left on', async () => {
    const d = deps(passed())
    await selfDeployPass('auto', d)
    const next = deps(passed({ inFlight: { tag: 'v1.2.0' } }), d.store, {
      1: { attemptId: 1, outcome: 'rolled_back', after: SERVED, reason: 'rolled back' },
    })
    await selfDeployPass('auto', next)
    expect(d.store.rows[0]).toMatchObject({
      tag: 'v1.2.0',
      sha: TARGET,
      beforeSha: SERVED,
      afterSha: SERVED,
      outcome: 'rolled_back',
      reason: 'rolled back',
    })
  })

  it('in auto records the attempt and launches its deploy', async () => {
    const d = deps(passed())
    const pass = await selfDeployPass('auto', d)
    expect(pass.launched).toBe(1)
    expect(d.store.rows[0]).toMatchObject({ outcome: 'started', tag: 'v1.2.0', beforeSha: SERVED })
    expect(d.launched).toEqual([
      expect.objectContaining({ attemptId: 1, tag: 'v1.2.0', sha: TARGET, before: SERVED }),
    ])
  })

  it('records a hold with its reason once, and again only when the reason changes', async () => {
    const store = memoryStore()
    await selfDeployPass('auto', deps(passed({ busy: [{ taskId: 3, stage: 'build' }] }), store))
    await selfDeployPass('auto', deps(passed({ busy: [{ taskId: 4, stage: 'build' }] }), store))
    await selfDeployPass('auto', deps(passed({ busy: [{ taskId: 4, stage: 'review' }] }), store))
    expect(store.rows).toEqual([
      expect.objectContaining({
        outcome: 'held',
        code: 'busy',
        reason: expect.stringMatching(/in build,/),
      }),
      expect.objectContaining({
        outcome: 'held',
        code: 'busy',
        reason: expect.stringMatching(/in review,/),
      }),
    ])
    await selfDeployPass(
      'auto',
      deps(passed({ releases: [{ tag: 'v1.3.0', sha: TARGET, round: 'found' }] }), store),
    )
    expect(store.rows.at(-1)).toMatchObject({
      outcome: 'held',
      code: 'not_passed',
      reason: 'v1.3.0 is not deployed: its dogfood round found problems',
    })
  })

  it('records how a launched deploy ended once its unit wrote the result', async () => {
    const store = memoryStore()
    await selfDeployPass('auto', deps(passed(), store))
    const rolledBack: DeployResult = {
      attemptId: 1,
      outcome: 'rolled_back',
      after: SERVED,
      reason: 'production did not serve v1.2.0 in time',
    }
    const pass = await selfDeployPass(
      'auto',
      deps(passed({ attempted: { 'v1.2.0': 'rolled_back' } }), store, { 1: rolledBack }),
    )
    expect(pass.ended).toEqual([{ id: 1, outcome: 'rolled_back' }])
    expect(store.rows[0]).toMatchObject({
      outcome: 'rolled_back',
      afterSha: SERVED,
      reason: 'production did not serve v1.2.0 in time',
      endedAt: NOW,
    })
  })

  it('keeps the attempt, however old, while its unit still runs or systemd cannot say', async () => {
    const store = memoryStore()
    await selfDeployPass('auto', deps(passed(), store))
    store.rows[0]!.createdAt = new Date(NOW.getTime() - 24 * 3_600_000)
    for (const running of [true, null]) {
      const later = deps(passed({ inFlight: { tag: 'v1.2.0' } }), store, {}, running)
      expect((await selfDeployPass('auto', later)).ended).toEqual([])
      expect(later.launched).toEqual([])
    }
    expect(store.rows[0]).toMatchObject({ outcome: 'started', endedAt: null })
  })

  it('fails an attempt only once its unit stopped without a result', async () => {
    const store = memoryStore()
    await selfDeployPass('auto', deps(passed(), store))
    await selfDeployPass('auto', deps(passed({ inFlight: { tag: 'v1.2.0' } }), store, {}, false))
    expect(store.rows[0]).toMatchObject({ outcome: 'failed', endedAt: NOW })
    expect(store.rows[0]!.reason).toMatch(/stopped without writing a result/)
  })

  it('records every change of the newest release on its way: no round, running, found', async () => {
    const store = memoryStore()
    for (const round of [null, 'running', 'running', 'found'] as const)
      await selfDeployPass(
        'auto',
        deps(passed({ releases: [{ tag: 'v1.3.0', sha: TARGET, round }] }), store),
      )
    expect(store.rows.map((r) => r.reason)).toEqual([
      'v1.3.0 is not deployed: it has no dogfood round',
      'v1.3.0 is not deployed: its dogfood round is still running',
      'v1.3.0 is not deployed: its dogfood round found problems',
    ])
  })

  it('keeps the attempt when the launch failed but systemd says its unit runs, or cannot say', async () => {
    for (const running of [true, null]) {
      const d = deps(passed(), memoryStore(), {}, running)
      d.launch = async () => {
        throw new Error('Command failed: systemd-run (timed out)')
      }
      await selfDeployPass('auto', d)
      expect(d.store.rows[0]).toMatchObject({ outcome: 'started', endedAt: null })
      // The next pass launches nothing more while it is in flight.
      const next = deps(passed({ inFlight: { tag: 'v1.2.0' } }), d.store, {}, running)
      await selfDeployPass('auto', next)
      expect(next.launched).toEqual([])
      expect(d.store.rows.filter((r) => r.outcome === 'started')).toHaveLength(1)
    }
  })

  it('keeps what the unit wrote when systemd-run timed out but the unit ran to its end', async () => {
    const NEWER = 'd'.repeat(40)
    const written: DeployResult = {
      attemptId: 1,
      outcome: 'deferred',
      after: NEWER,
      reason: `production serves ${NEWER}, not ${SERVED}, the commit the plan was made over; nothing changed`,
    }
    const d = deps(passed(), memoryStore(), { 1: written })
    d.launch = async () => {
      throw new Error('Command failed: systemd-run (timed out)')
    }
    const pass = await selfDeployPass('auto', d)
    expect(d.store.rows[0]).toMatchObject({
      outcome: 'deferred',
      afterSha: NEWER,
      reason: written.reason,
    })
    expect(pass.ended).toEqual([{ id: 1, outcome: 'deferred' }])
  })

  it('records a launch systemd refused, its unit confirmed not running, as a failed attempt', async () => {
    const d = deps(passed())
    d.launch = async () => {
      throw new Error('Unit aifactory-self-deploy-v1.2.0.service already exists.')
    }
    await selfDeployPass('auto', d)
    expect(d.store.rows[0]).toMatchObject({
      outcome: 'failed',
      reason:
        'the deploy unit did not start: Unit aifactory-self-deploy-v1.2.0.service already exists.',
    })
  })
})

describe('the transient unit of a deploy', () => {
  const plan: DeployPlan = {
    attemptId: 9,
    repository: 'getloopscale/loopfactory',
    tag: 'v1.2.0',
    sha: TARGET,
    before: SERVED,
    root: '/home/factory/loopfactory',
    remote: 'origin',
    resultFile: '/state/9.result.json',
  }

  it('runs the deploy in a unit of its own, named for the tag, with no secret on its command line', () => {
    const command = launchCommand(
      plan,
      '/state/9.plan.json',
      { PATH: '/usr/bin', HOME: '/home/factory', DATABASE_URL: 'postgres://secret' },
      '/usr/bin/node',
    )
    expect(command).toEqual([
      'systemd-run',
      '--user',
      '--unit=aifactory-self-deploy-v1.2.0',
      '--collect',
      '--no-block',
      '--property=RuntimeMaxSec=28800',
      '--working-directory=/home/factory/loopfactory',
      '--setenv=PATH=/usr/bin',
      '--setenv=HOME=/home/factory',
      '/usr/bin/node',
      '--import',
      'tsx',
      '/home/factory/loopfactory/src/server/self-deploy/run-deploy.ts',
      '/state/9.plan.json',
    ])
    expect(command.join(' ')).not.toContain('secret')
    expect(unitFor('release/v1 2')).toBe('aifactory-self-deploy-release-v1-2')
  })

  it('writes the plan where the unit reads it and starts systemd-run', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'self-deploy-'))
    const ran: string[][] = []
    const host = hostDeps(
      { FACTORY_SELF_DEPLOY_STATE_DIR: stateDir, PATH: '/bin', HOME: '/h' },
      { root: '/srv/factory', repository: 'getloopscale/loopfactory' },
      async (command, args) => {
        ran.push([command, ...args])
      },
    )
    const made = host.planFor(9, { tag: 'v1.2.0', sha: TARGET, before: SERVED })
    expect(made).toMatchObject({ root: '/srv/factory', remote: 'origin' })
    expect(made.resultFile).toBe(join(stateDir, '9.result.json'))
    await host.launch(made)
    expect(JSON.parse(readFileSync(join(stateDir, '9.plan.json'), 'utf8'))).toEqual(made)
    expect(ran[0]?.[0]).toBe('systemd-run')
    expect(host.readResult(9)).toBeUndefined()
  })
})

describe('whether the unit of an earlier deploy still works on the checkout', () => {
  it('is done only once systemd says inactive or failed, and unknown when it cannot say', async () => {
    expect(stillRunning('active')).toBe(true)
    expect(stillRunning('deactivating')).toBe(true)
    expect(stillRunning('inactive')).toBe(false)
    expect(stillRunning('failed')).toBe(false)
    expect(stillRunning(null)).toBeNull()
    const asked: string[] = []
    const host = hostDeps(
      { FACTORY_SELF_DEPLOY_STATE_DIR: '/x' },
      { root: '/srv', repository: 'o/r' },
      async () => {},
      async (unit) => {
        asked.push(unit)
        return 'activating'
      },
    )
    expect(await host.unitRunning('v1.2.0')).toBe(true)
    expect(asked).toEqual(['aifactory-self-deploy-v1.2.0.service'])
  })
})
