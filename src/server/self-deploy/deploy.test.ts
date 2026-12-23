import { describe, expect, it, vi } from 'vitest'

import type { Served } from '../release-check/staging'

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  backupPath,
  stoppingUnits,
  launchDeploy,
  parseCount,
  restoreDump,
  runDeploy,
  workerUnits,
  type DeployDeps,
  type DeployPlan,
  type RestoreIo,
} from './deploy'

const BEFORE = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const DUMP = '/home/factory/backups/aifactory/factory-20261222-100000.dump'
const WORKERS =
  'aifactory-worker@1.service loaded active running w\naifactory-worker@2.service loaded active running w\n'

const PLAN: DeployPlan = {
  attemptId: 4,
  tag: 'v0.31.0',
  commit: TARGET,
  before: BEFORE,
  dir: '/home/factory/loopfactory',
  remote: 'origin',
  healthUrl: 'http://127.0.0.1:3000',
  waitMs: 10_000,
  resultFile: '/state/attempt-4.result.json',
}

type Setup = {
  /** What `/api/health` answers, in turn; the last one stays. */
  initial?: Served
  afterDrain?: Served
  served: Served[]
  /** The counts of applied migrations, read before and after `db:migrate`; an Error is a read that fails. */
  migrations?: (number | Error)[]
  workerStartMs?: number
  drainExpired?: boolean
  /** A command that fails: its words, joined by spaces, start with this. */
  fails?: string
  failureMessage?: string
  failAfterStop?: string
  /** What the first listing of the workers answers. */
  listed?: string
  /** What the listing after the drain answers: an instance still running. */
  left?: string
  /** What the tag points at once fetched. */
  remoteAfterDrain?: string | null
  tagged?: string
  /** Why the restore fails, when it does. */
  restoreFails?: string
}

function deploy(setup: Setup) {
  const steps: string[] = []
  let clock = 0
  const answers = [
    setup.initial ?? { commit: BEFORE },
    setup.afterDrain ?? { commit: BEFORE },
    ...setup.served,
  ]
  const counts = [...(setup.migrations ?? [80, 80])]
  const drains: { reason: string; steps: string[] }[] = []
  const deps: DeployDeps = {
    recordDrain: (reason: string) => {
      drains.push({ reason, steps: [...steps] })
    },
    run: async (command, args) => {
      const line = [command, ...args].join(' ')
      steps.push(line)
      if (line === START) clock += setup.workerStartMs ?? 0
      if (
        setup.drainExpired &&
        line.startsWith('systemctl --user stop aifactory-worker') &&
        clock === 0
      ) {
        clock += 120000
        throw new Error('timeout')
      }
      if (
        setup.failAfterStop &&
        steps.some((s) => s.startsWith('systemctl --user stop aifactory-worker')) &&
        line.startsWith(setup.failAfterStop)
      )
        throw new Error('read failed')
      if (setup.fails && line.startsWith(setup.fails))
        throw new Error(setup.failureMessage ?? `${setup.fails} broke`)
      if (line.startsWith('systemctl --user list-units --plain --no-legend --state=deactivating '))
        return WORKERS
      if (line.startsWith('systemctl --user list-units'))
        return steps.filter((s) => s.startsWith(LIST)).length > 1
          ? (setup.left ?? '')
          : (setup.listed ?? WORKERS)
      if (drains.length && setup.remoteAfterDrain !== undefined) {
        if (line.startsWith('git fetch') && setup.remoteAfterDrain === null)
          throw new Error('deleted')
        if (line.startsWith('git rev-parse')) return String(setup.remoteAfterDrain)
      }
      if (line.startsWith('git rev-parse')) return `${setup.tagged ?? TARGET}\n`
      if (line === 'pnpm backup')
        return `> aifactory@0.2.0 backup\n${JSON.stringify({ event: 'backup', path: DUMP, pruned: [] })}\n`
      return ''
    },
    served: async () => (answers.length > 1 ? answers.shift()! : answers[0]),
    migrations: async () => {
      const next = counts.shift()
      if (next === undefined) throw new Error('read too often')
      if (next instanceof Error) throw next
      steps.push(`count migrations: ${next}`)
      return next
    },
    restore: vi.fn(async (backup: string) => {
      steps.push(`restore ${backup}`)
      if (setup.restoreFails) throw new Error(setup.restoreFails)
      return 'factory_before_restore_1'
    }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
  }
  return { drains, steps, restore: deps.restore, result: runDeploy(PLAN, deps, {}) }
}

const START = 'systemctl --user start aifactory-worker@1.service aifactory-worker@2.service'
const RESTART = ['systemctl --user restart aifactory.service']

const LIST =
  'systemctl --user list-units --plain --no-legend --state=active,activating,reloading,deactivating aifactory-worker@*.service'
const DEPLOY_STEPS = [
  LIST,
  'git fetch --force origin refs/tags/v0.31.0:refs/tags/v0.31.0',
  'git rev-parse refs/tags/v0.31.0^{commit}',
  'systemctl --user stop aifactory-worker@1.service aifactory-worker@2.service',
  LIST,
  'git fetch --force origin refs/tags/v0.31.0:refs/tags/v0.31.0',
  'git rev-parse refs/tags/v0.31.0^{commit}',
  `git checkout --detach ${TARGET}`,
  'pnpm install --frozen-lockfile',
  'pnpm build',
  'pnpm backup',
  'count migrations: 80',
  'pnpm db:migrate',
  'count migrations: 80',
  ...RESTART,
]

describe('runDeploy (#1188)', () => {
  it('does not overwrite production if its served commit changed after admission', async () => {
    const run = deploy({ initial: { commit: TARGET }, served: [] })
    expect(await run.result).toMatchObject({ outcome: 'blocked', commitAfter: TARGET })
    expect(run.steps.some((step) => step.includes(' stop '))).toBe(false)
    expect(run.drains).toEqual([])
    expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
  })
  it.each([{ commit: 'c'.repeat(40) }, { error: 'health unavailable' }])(
    'restarts workers without replacing production if the drain ends with %o',
    async (afterDrain) => {
      const run = deploy({ afterDrain, drainExpired: true, served: [{ commit: TARGET }] })
      expect(await run.result).toMatchObject({
        outcome: 'blocked',
        commitAfter: 'commit' in afterDrain ? afterDrain.commit : null,
        drain: expect.stringContaining('drain limit reached'),
      })
      expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
      expect(run.steps.at(-1)).toBe(START)
    },
  )
  it.each(['d'.repeat(40), null])(
    'recovers workers without checkout when the remote tag becomes %s during drain',
    async (remoteAfterDrain) => {
      const run = deploy({ remoteAfterDrain, served: [{ commit: TARGET }] })
      expect(await run.result).toMatchObject({
        outcome: 'blocked',
        commitAfter: BEFORE,
        drain: expect.any(String),
      })
      expect(run.steps.at(-1)).toBe(START)
      expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
    },
  )
  it.each([
    LIST,
    'systemctl --user list-units --plain --no-legend --state=deactivating ',
    'git rev-parse',
  ])('recovers workers and blocks a failed read during drain at %s', async (failAfterStop) => {
    const run = deploy({ failAfterStop, drainExpired: true, served: [] })
    expect(await run.result).toMatchObject({ outcome: 'blocked', commitAfter: BEFORE })
    expect(run.steps.at(-1)).toBe(START)
    expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
  })
  it.each([
    'initial listing',
    'draining list',
    'kill',
    'forced stop',
    'final listing',
    'worker restart',
  ])('bounds a stalled %s and never checks out without verifying the drain', async (stall) => {
    vi.useFakeTimers()
    try {
      const calls: string[] = []
      const signals = new Map<string, AbortSignal | undefined>()
      const recorded = vi.fn()
      let stopped = false
      const result = runDeploy(
        PLAN,
        {
          recordDrain: recorded,
          served: async () => ({ commit: BEFORE }),
          migrations: async () => 0,
          restore: async () => '',
          run: async (_, args, options) => {
            if (args.includes('rev-parse')) return TARGET
            if (args.includes('fetch')) return ''
            const action = args.includes('list-units')
              ? !stopped
                ? 'initial listing'
                : args.includes('--state=deactivating')
                  ? 'draining list'
                  : 'final listing'
              : args.includes('stop')
                ? stopped
                  ? 'forced stop'
                  : 'graceful stop'
                : args.includes('kill')
                  ? 'kill'
                  : args.includes('start')
                    ? 'worker restart'
                    : 'unexpected'
            calls.push(action)
            signals.set(action, options.signal)
            if (action === 'graceful stop') stopped = true
            if (action === stall || action === 'graceful stop') return new Promise<string>(() => {})
            if (action === 'initial listing') return WORKERS
            if (action === 'worker restart') return ''
            // Time spent on one command comes out of the next command's allowance.
            await new Promise((resolve) => setTimeout(resolve, 3000))
            return WORKERS
          },
        },
        {},
      )
      const finished = vi.fn()
      void result.then(finished)
      await vi.advanceTimersByTimeAsync(
        stall === 'initial listing' ? 15000 : stall === 'worker restart' ? 150000 : 135000,
      )
      expect(finished).toHaveBeenCalledOnce()
      expect(signals.get(stall)?.aborted).toBe(true)
      expect(calls).not.toContain('unexpected')
      expect(calls.at(-1)).toBe(stall === 'initial listing' ? stall : 'worker restart')
      expect((await result).reason).toContain('timed out')
      if (stopped) {
        expect(signals.get('graceful stop')?.aborted).toBe(true)
        expect(recorded).toHaveBeenCalledOnce()
        expect((await result).drain).toMatch(/drain/i)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops remaining workers after the drain deadline before backup and restarts them after health', async () => {
    const run = deploy({ served: [{ commit: TARGET }], drainExpired: true })
    expect(await run.result).toMatchObject({
      outcome: 'deployed',
      drain: expect.stringMatching(/2 workers for lease redelivery/),
    })
    const kill = run.steps.indexOf(
      'systemctl --user kill --signal=SIGKILL aifactory-worker@1.service aifactory-worker@2.service',
    )
    expect(kill).toBeGreaterThan(0)
    expect(kill).toBeLessThan(run.steps.indexOf('pnpm backup'))
    expect(run.steps.at(-1)).toBe(START)
  })
  it('drains a worker that was already stopping with a job, and starts again only the running ones', async () => {
    const run = deploy({
      listed: WORKERS + 'aifactory-worker@3.service loaded deactivating stop-sigterm w\n',
      served: [{ commit: TARGET }],
      drainExpired: true,
    })
    expect(await run.result).toMatchObject({ outcome: 'deployed' })
    const stop = run.steps.indexOf(
      'systemctl --user stop aifactory-worker@1.service aifactory-worker@2.service aifactory-worker@3.service',
    )
    expect(stop).toBeGreaterThan(0)
    expect(run.steps.filter((step) => step === run.steps[stop])).toHaveLength(2)
    expect(run.steps.lastIndexOf(run.steps[stop])).toBeLessThan(run.steps.indexOf('pnpm backup'))
    expect(stop).toBeLessThan(run.steps.indexOf('pnpm backup'))
    expect(run.steps.at(-1)).toBe(START)
  })
  it('refuses to replace production when the final worker listing is unreadable', async () => {
    const run = deploy({ left: 'unrecognized systemd output', served: [{ commit: TARGET }] })
    expect(await run.result).toMatchObject({
      outcome: 'blocked',
      reason: expect.stringContaining('worker'),
    })
    expect(run.steps.at(-1)).toBe(START)
    expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
  })

  it('replaces nothing while a worker is still running after the drain', async () => {
    const run = deploy({
      left: 'aifactory-worker@3.service loaded deactivating stop-sigterm w\n',
      served: [{ commit: TARGET }],
    })
    expect(await run.result).toMatchObject({
      outcome: 'failed',
      commitAfter: BEFORE,
      reason: expect.stringContaining('aifactory-worker@3.service'),
    })
    expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
    expect(run.steps.at(-1)).toBe(START)
  })
  it('replaces nothing when no worker was listed but one runs at the check', async () => {
    const run = deploy({ listed: '', left: WORKERS, served: [{ commit: TARGET }] })
    expect(await run.result).toMatchObject({ outcome: 'failed', commitAfter: BEFORE })
    expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
  })
  it('recovers workers without moving the checkout when drain fails early', async () => {
    const run = deploy({ served: [], fails: 'systemctl --user stop aifactory-worker' })
    expect(await run.result).toMatchObject({ outcome: 'failed', commitAfter: BEFORE })
    expect(run.steps.at(-1)).toBe(START)
    expect(run.steps).not.toContain('pnpm backup')
    expect(run.steps.some((step) => step.startsWith('git checkout'))).toBe(false)
  })
  it('fetches, checks out the verified commit, installs, builds, backs up, migrates, restarts and sees it served', async () => {
    const run = deploy({ served: [{ commit: BEFORE }, { commit: TARGET }] })
    expect(await run.result).toEqual({
      outcome: 'deployed',
      drain: 'workers drained within two minutes',
      reason: 'production serves v0.31.0 (bbbbbbbbbbbb)',
      commitAfter: TARGET,
      migrated: false,
      backup: DUMP,
    })
    expect(run.steps).toEqual([...DEPLOY_STEPS, START])
  })

  it('persists the drain before backup or checkout, even when installation fails', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'pnpm install' })
    await run.result
    expect(run.drains).toHaveLength(1)
    expect(run.drains[0].reason).toContain('workers drained')
    expect(run.drains[0].steps.join(' ')).not.toMatch(/backup|checkout/)
    expect(run.steps.join(' ')).toContain('pnpm install')
  })
  it('blocks a moved tag before draining workers or replacing production', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], tagged: 'c'.repeat(40) })
    expect(await run.result).toMatchObject({
      outcome: 'blocked',
      commitAfter: BEFORE,
      reason: 'v0.31.0 points at cccccccccccc, not at bbbbbbbbbbbb, the commit its gate passed on',
    })
    expect(run.drains).toEqual([])
    expect(run.steps.some((step) => step.startsWith('git checkout'))).toBe(false)
  })

  it('keeps a verified rollback when workers take 16 seconds to start', async () => {
    const run = deploy({
      served: [
        ...Array.from({ length: 6 }, () => ({ error: 'connection refused' })),
        { commit: BEFORE },
      ],
      workerStartMs: 16_000,
    })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', commitAfter: BEFORE })
    expect(result.reason).toContain('connection refused')
    expect(result.reason).toContain(
      'production is back at aaaaaaaaaaaa. could not start workers: timed out',
    )
    expect(run.steps).toContain(`git checkout --detach ${BEFORE}`)
    expect(run.steps.filter((step) => step === RESTART[0])).toHaveLength(2)
  })

  it('keeps a verified deployment when systemd rejects worker startup', async () => {
    const run = deploy({
      served: [{ commit: TARGET }],
      fails: START,
      failureMessage: 'unit unavailable',
    })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'deployed', commitAfter: TARGET })
    expect(result.reason).toContain('production serves v0.31.0')
    expect(result.reason).toContain('could not start workers: unit unavailable')
  })

  it('keeps a post-drain read failure retryable when worker startup times out', async () => {
    const run = deploy({ served: [], afterDrain: { error: 'offline' }, workerStartMs: 16_000 })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'blocked', commitAfter: null })
    expect(result.reason).toContain('could not read production health: offline')
    expect(result.reason).toContain('could not start workers: timed out')
    expect(run.steps.join(' ')).not.toContain('checkout')
  })

  it('rolls back to the commit served before when the health check never reports the tag, with no restore when nothing migrated', async () => {
    const run = deploy({ served: [{ commit: BEFORE }] })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', commitAfter: BEFORE, migrated: false })
    expect(result.reason).toMatch(/production serves commit aaaaaaaaaaaa, not v0\.31\.0/)
    expect(result.reason).toMatch(/production is back at aaaaaaaaaaaa$/)
    expect(run.steps.slice(DEPLOY_STEPS.length)).toEqual([
      `git checkout --detach ${BEFORE}`,
      'pnpm install --frozen-lockfile',
      'pnpm build',
      ...RESTART,
      START,
    ])
    expect(run.restore).not.toHaveBeenCalled()
  })

  it('stops the server and each worker by name, restores the backup and starts them again when a migration ran', async () => {
    const run = deploy({
      served: [
        { error: 'connection refused' },
        { error: 'connection refused' },
        { commit: BEFORE },
      ],
      migrations: [80, 81],
    })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', migrated: true, backup: DUMP })
    expect(result.reason).toMatch(
      /the backup was restored \(the migrated database is kept as factory_before_restore_1\)$/,
    )
    expect(run.steps.slice(DEPLOY_STEPS.length)).toEqual([
      `git checkout --detach ${BEFORE}`,
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'systemctl --user stop aifactory.service',
      `restore ${DUMP}`,
      ...RESTART,
      START,
    ])
  })

  it('does not restore after a migration that failed and changed nothing', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'pnpm db:migrate' })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', migrated: false })
    expect(result.reason).toMatch(/^the migrations of v0\.31\.0 failed: pnpm db:migrate broke/)
    expect(run.restore).not.toHaveBeenCalled()
  })

  it('asks again for a count of the migrations that could not be read', async () => {
    const run = deploy({
      served: [{ commit: BEFORE }],
      migrations: [80, new Error('psql: connection refused'), 81],
    })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', migrated: true })
    expect(run.restore).toHaveBeenCalledWith(DUMP)
  })

  it('never restores without reading that a migration ran, and leaves the failure for a person', async () => {
    const refused = new Error('psql: connection refused')
    const run = deploy({
      served: [{ commit: BEFORE }],
      migrations: [80, refused, refused, refused],
    })
    const result = await run.result
    expect(run.restore).not.toHaveBeenCalled()
    expect(result).toMatchObject({ outcome: 'failed', migrated: false, commitAfter: BEFORE })
    expect(result.reason).toMatch(
      /could not be told \(psql: connection refused\), so the backup .* was not restored: a person must check the database$/,
    )
    expect(run.steps).toContain(`git checkout --detach ${BEFORE}`)
  })

  it('never restores when the count of migrations went down, and leaves it to a person', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], migrations: [80, 79] })
    const result = await run.result
    expect(run.restore).not.toHaveBeenCalled()
    expect(result).toMatchObject({ outcome: 'failed', migrated: false })
    expect(result.reason).toMatch(
      /could not be told \(the count went down from 80 to 79\), so the backup .* was not restored/,
    )
  })

  it('never restores over a count that is not a whole number', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], migrations: [80, -1, Number.NaN, 2.5] })
    const result = await run.result
    expect(run.restore).not.toHaveBeenCalled()
    expect(result).toMatchObject({ outcome: 'failed', migrated: false })
    expect(result.reason).toMatch(/not a number: 2\.5\), so the backup/)
  })

  it('starts production again when the restore failed after it was stopped', async () => {
    const run = deploy({
      served: [{ commit: BEFORE }],
      migrations: [80, 81],
      restoreFails: 'the dump could not be restored, and the production database was not touched',
    })
    const result = await run.result
    expect(result.outcome).toBe('failed')
    expect(result.reason).toMatch(
      /the production database was not touched; production was started again/,
    )
    expect(run.steps.slice(-3)).toEqual([`restore ${DUMP}`, ...RESTART, START])
  })

  it('rolls back a build that failed, with no restore since nothing migrated', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'pnpm build' })
    const result = await run.result
    expect(result.outcome).toBe('failed')
    // The rollback's own build fails the same way, so the failure says both.
    expect(result.reason).toMatch(
      /the build of v0\.31\.0 failed: pnpm build broke; the rollback failed/,
    )
    expect(run.steps).not.toContain('pnpm db:migrate')
    expect(run.restore).not.toHaveBeenCalled()
  })

  it.each([{ error: 'unavailable' }, { commit: null }])(
    'blocks before draining when health returns %o',
    async (initial) => {
      const run = deploy({ initial, served: [] })
      expect(await run.result).toMatchObject({ outcome: 'blocked', commitAfter: null })
      expect(run.drains).toEqual([])
      expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
    },
  )

  it.each(['git rev-parse', 'systemctl --user list-units'])(
    'blocks when the initial read fails at %s',
    async (fails) => {
      const run = deploy({ fails, served: [] })
      expect(await run.result).toMatchObject({ outcome: 'blocked', commitAfter: BEFORE })
      expect(run.steps.join(' ')).not.toMatch(/checkout|backup|restart/)
    },
  )

  it('keeps the remote URL out of the blocked attempt when git prints it', async () => {
    const run = deploy({
      served: [],
      fails: 'git fetch',
      failureMessage: 'failed to fetch https://private.example/repo',
    })
    const result = await run.result
    expect(result.reason).toContain('could not fetch v0.31.0')
    expect(result.reason).not.toContain('private.example')
  })

  it('changes nothing when the tag cannot be fetched', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'git fetch' })
    expect(await run.result).toMatchObject({ outcome: 'blocked', commitAfter: BEFORE })
    expect(run.steps).toHaveLength(2)
  })

  it('reports a rollback that did not come back as failed', async () => {
    const run = deploy({ served: [{ error: 'connection refused' }] })
    const result = await run.result
    expect(result.outcome).toBe('failed')
    expect(result.reason).toMatch(/the rollback did not come back/)
  })
})

describe('backupPath and workerUnits', () => {
  it('reads the path of the dump from what pnpm backup printed', () => {
    expect(backupPath(`> backup\n${JSON.stringify({ event: 'backup', path: DUMP })}\n`)).toBe(DUMP)
    expect(backupPath('nothing')).toBeNull()
  })

  it('reads the worker instances systemd lists', () => {
    expect(workerUnits(WORKERS)).toEqual([
      'aifactory-worker@1.service',
      'aifactory-worker@2.service',
    ])
    expect(workerUnits('')).toEqual([])
    expect(stoppingUnits(WORKERS)).toEqual([])
    expect(
      stoppingUnits(WORKERS + 'aifactory-worker@3.service loaded deactivating stop-sigterm w'),
    ).toEqual(['aifactory-worker@3.service'])
  })
})

describe('restoreDump', () => {
  const dumpFile = () => {
    const path = join(mkdtempSync(join(tmpdir(), 'self-deploy-')), 'factory.dump')
    writeFileSync(path, 'dump')
    return path
  }
  /** A fake Postgres: `fail` names a statement that is refused, as Postgres refuses one. */
  const io = (fail: { restore?: boolean; refuse?: string } = {}) => {
    const calls: string[] = []
    const restoreIo: RestoreIo = {
      sql: async (db, query) => {
        calls.push(`${db}: ${query}`)
        if (fail.refuse && query === fail.refuse) throw new Error('refused')
        return ''
      },
      pgRestore: async (_dump, db) => {
        calls.push(`pg_restore into ${db}`)
        if (fail.restore) throw new Error('pg_restore: input file is too short')
      },
    }
    return { calls, restoreIo }
  }

  it('restores into a database it creates, then puts it in place and keeps the migrated one', async () => {
    const { calls, restoreIo } = io()
    expect(await restoreDump(dumpFile(), 'factory', restoreIo, 7)).toBe('aifactory_kept_7')
    expect(calls).toEqual([
      'postgres: create database aifactory_restore_7',
      'pg_restore into aifactory_restore_7',
      "postgres: select pg_terminate_backend(pid) from pg_stat_activity where datname = 'factory' and pid <> pg_backend_pid()",
      'postgres: alter database factory rename to aifactory_kept_7',
      'postgres: alter database aifactory_restore_7 rename to factory',
    ])
    expect(calls.some((call) => call.includes('drop'))).toBe(false)
  })

  it('never drops a database of the scratch name that it did not create', async () => {
    const { calls, restoreIo } = io({ refuse: 'create database aifactory_restore_7' })
    await expect(restoreDump(dumpFile(), 'factory', restoreIo, 7)).rejects.toThrow(/refused/)
    expect(calls).toEqual(['postgres: create database aifactory_restore_7'])
  })

  it('keeps every name it uses distinct from a production name of 63 characters', async () => {
    const long = 'f'.repeat(63)
    const { calls, restoreIo } = io()
    expect(await restoreDump(dumpFile(), long, restoreIo, 1_797_971_583_294)).toBe(
      'aifactory_kept_1797971583294',
    )
    for (const name of ['aifactory_restore_1797971583294', 'aifactory_kept_1797971583294']) {
      expect(name.length).toBeLessThanOrEqual(63)
      expect(name).not.toBe(long)
    }
    expect(calls).toContain(
      `postgres: alter database ${long} rename to aifactory_kept_1797971583294`,
    )
  })

  it('refuses a name Postgres would truncate, fold or that is not plain', async () => {
    const { calls, restoreIo } = io()
    for (const db of ['f'.repeat(64), 'Factory', 'factory; drop'])
      await expect(restoreDump(dumpFile(), db, restoreIo)).rejects.toThrow(/not a plain/)
    expect(calls).toEqual([])
  })

  it('touches nothing when the dump cannot be opened', async () => {
    const { calls, restoreIo } = io()
    await expect(restoreDump('/nowhere/factory.dump', 'factory', restoreIo)).rejects.toThrow(
      /ENOENT/,
    )
    expect(calls).toEqual([])
  })

  it('leaves the production database alone and drops only its own database when the dump does not restore', async () => {
    const { calls, restoreIo } = io({ restore: true })
    await expect(restoreDump(dumpFile(), 'factory', restoreIo, 7)).rejects.toThrow(
      /the production database was not touched: pg_restore: input file is too short/,
    )
    expect(calls.some((call) => call.includes('rename'))).toBe(false)
    expect(calls.at(-1)).toBe('postgres: drop database if exists aifactory_restore_7 with (force)')
  })

  it('leaves the production database in place when it cannot be set aside', async () => {
    const { calls, restoreIo } = io({ refuse: 'alter database factory rename to aifactory_kept_7' })
    await expect(restoreDump(dumpFile(), 'factory', restoreIo, 7)).rejects.toThrow(
      /could not be set aside, and was not touched/,
    )
    expect(calls.at(-1)).toBe('postgres: drop database if exists aifactory_restore_7 with (force)')
  })

  it('puts the production database back when the restored one cannot take its place', async () => {
    const { calls, restoreIo } = io({
      refuse: 'alter database aifactory_restore_7 rename to factory',
    })
    await expect(restoreDump(dumpFile(), 'factory', restoreIo, 7)).rejects.toThrow(/was put back/)
    expect(calls.at(-1)).toBe('postgres: alter database aifactory_kept_7 rename to factory')
  })
})

describe('parseCount', () => {
  it('reads only digits, and refuses an empty or other answer', () => {
    expect(parseCount('81\n')).toBe(81)
    expect(parseCount('0')).toBe(0)
    for (const output of ['', '  ', '-1', '8.5', 'ERROR', '1e3'])
      expect(() => parseCount(output), JSON.stringify(output)).toThrow(/not a number/)
  })
})

describe('launchDeploy', () => {
  it('writes the plan and starts the runner in a transient unit named after the tag', async () => {
    const state = mkdtempSync(join(tmpdir(), 'self-deploy-state-'))
    const commands: { command: string; args: string[]; cwd: string }[] = []
    const unit = await launchDeploy(
      { attemptId: 9, tag: 'v0.31.0', commit: TARGET, before: BEFORE },
      { stateDir: state, env: { PATH: '/usr/bin' }, dir: '/home/factory/loopfactory' },
      async (command, args, { cwd }) => {
        commands.push({ command, args, cwd })
        return ''
      },
    )
    expect(unit).toBe('aifactory-self-deploy-v0.31.0')
    const planFile = join(state, 'attempt-9.json')
    expect(commands).toEqual([
      {
        command: 'systemd-run',
        cwd: '/home/factory/loopfactory',
        args: [
          '--user',
          '--unit=aifactory-self-deploy-v0.31.0',
          '--collect',
          '--no-block',
          '--working-directory=/home/factory/loopfactory',
          '--setenv=PATH=/usr/bin',
          '/home/factory/loopfactory/node_modules/.bin/tsx',
          '/home/factory/loopfactory/src/server/self-deploy/runner.ts',
          planFile,
        ],
      },
    ])
    expect(JSON.parse(readFileSync(planFile, 'utf8'))).toEqual({
      attemptId: 9,
      tag: 'v0.31.0',
      commit: TARGET,
      before: BEFORE,
      dir: '/home/factory/loopfactory',
      remote: 'origin',
      healthUrl: 'http://127.0.0.1:3000',
      waitMs: 180_000,
      resultFile: join(state, 'attempt-9.result.json'),
    })
  })
})
