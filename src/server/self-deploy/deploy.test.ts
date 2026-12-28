import { describe, expect, it, vi } from 'vitest'

import type { Served } from '../release-check/staging'

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  backupPath,
  drainWorkers,
  DRAIN_MS,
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
const DUMP = '/home/factory/backups/loopfactory/factory-20261222-100000.dump'
const WORKERS =
  'loopfactory-worker@1.service loaded active running w\nloopfactory-worker@2.service loaded active running w\n'

function liveWorkers(args: string[]) {
  return args
    .filter((arg) => arg.endsWith('.service'))
    .map(
      (unit, i) =>
        `Id=${unit}\nActiveState=deactivating\nMainPID=123\nInvocationID=${String(i + 1).repeat(32)}`,
    )
    .join('\n\n')
}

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
  served: Served[]
  /** The counts of applied migrations, read before and after `db:migrate`; an Error is a read that fails. */
  migrations?: (number | Error)[]
  /** A command that fails: its words, joined by spaces, start with this. */
  fails?: string
  /** What the tag points at once fetched. */
  tagged?: string
  afterDrain?: 'moved' | 'fetch' | 'rev-parse' | 'invalid'
  busy?: boolean
  recordFails?: boolean
  finalState?: string
  afterKill?: string[]
  /** Why the restore fails, when it does. */
  restoreFails?: string
}

function deploy(setup: Setup) {
  const steps: string[] = []
  const confirmed: string[] = []
  const afterKill = setup.afterKill ?? ['ActiveState=inactive\nMainPID=0']
  let clock = 0
  let fetched = setup.tagged ?? TARGET
  const answers = [...setup.served]
  const counts = [...(setup.migrations ?? [80, 80])]
  const deps: DeployDeps = {
    recordDrain: async (id) => {
      steps.push(`record drain ${id}`)
      if (setup.recordFails) throw new Error('drain record failed')
      return async (_, invocation) => {
        confirmed.push(invocation)
        steps.push(`confirm drain ${id}`)
      }
    },
    run: async (command, args) => {
      const line = [command, ...args].join(' ')
      steps.push(line)
      if (setup.fails && line.startsWith(setup.fails)) throw new Error(`${setup.fails} broke`)
      if (line.startsWith('systemctl --user list-units')) return WORKERS
      if (line.includes('InvocationID')) return setup.finalState ?? liveWorkers(args)
      if (args.includes('--property=ActiveState,MainPID'))
        return afterKill.length > 1 ? afterKill.shift()! : afterKill[0]
      if (line.startsWith('systemctl --user show'))
        return setup.busy ? 'inactive\ndeactivating' : 'inactive\ninactive'
      if (clock && setup.afterDrain && command === 'git') {
        if (args[0] === 'rev-parse' && setup.afterDrain === 'invalid') return ''
        if (args[0] === setup.afterDrain) throw new Error('remote unavailable')
        if (args[0] === 'fetch' && setup.afterDrain === 'moved') fetched = 'c'.repeat(40)
      }
      if (line.startsWith('git rev-parse')) return `${fetched}\n`
      if (line === 'pnpm backup')
        return `> loopfactory@0.2.0 backup\n${JSON.stringify({ event: 'backup', path: DUMP, pruned: [] })}\n`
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
  return { steps, confirmed, restore: deps.restore, result: runDeploy(PLAN, deps, {}) }
}

const RESTART = [
  'systemctl --user restart loopfactory.service',
  'systemctl --user restart --no-block loopfactory-worker@1.service loopfactory-worker@2.service',
]

const VERIFY_TAG = [
  'git fetch --force origin refs/tags/v0.31.0:refs/tags/v0.31.0',
  'git rev-parse refs/tags/v0.31.0^{commit}',
]
const PRUNE = 'pnpm run --if-present assets:prune'
const HEALTHY_RESTART = [RESTART[0], PRUNE, RESTART[1]]
const DEPLOY_STEPS = [
  ...VERIFY_TAG,
  'systemctl --user list-units --plain --no-legend --state=active,activating,reloading,deactivating loopfactory-worker@*.service',
  'systemctl --user stop --no-block --job-mode=replace loopfactory-worker@1.service loopfactory-worker@2.service',
  'systemctl --user show --property=ActiveState --value loopfactory-worker@1.service loopfactory-worker@2.service',
  ...VERIFY_TAG,
  `git checkout --detach ${TARGET}`,
  'pnpm install --frozen-lockfile',
  'pnpm build',
  'pnpm backup',
  'count migrations: 80',
  'pnpm db:migrate',
  'count migrations: 80',
  ...HEALTHY_RESTART,
]

describe('runDeploy (#1188)', () => {
  it('fetches, checks out the verified commit, installs, builds, backs up, migrates, restarts and sees it served', async () => {
    const run = deploy({ served: [{ commit: BEFORE }, { commit: TARGET }] })
    expect(await run.result).toEqual({
      outcome: 'deployed',
      reason: 'production serves v0.31.0 (bbbbbbbbbbbb)',
      commitAfter: TARGET,
      migrated: false,
      backup: DUMP,
    })
    expect(run.steps).toEqual(DEPLOY_STEPS)
  })

  it('retains assets when the server cannot restart on either build', async () => {
    const run = deploy({ served: [], fails: RESTART[0] })
    expect(await run.result).toMatchObject({ outcome: 'failed' })
    expect(run.steps).not.toContain(PRUNE)
  })

  it('keeps the healthy release and resumes workers if cleanup fails', async () => {
    const run = deploy({ served: [{ commit: TARGET }], fails: PRUNE })
    expect(await run.result).toMatchObject({ outcome: 'deployed' })
    expect(run.steps).toEqual(DEPLOY_STEPS)
  })

  it('finishes a deployment after forcing only workers still draining at the limit', async () => {
    const run = deploy({ served: [{ commit: TARGET }], busy: true })
    expect(await run.result).toMatchObject({ outcome: 'deployed', commitAfter: TARGET })
    expect(
      run.steps.filter((step) => step.includes(' kill ') || step.startsWith('record')),
    ).toEqual([
      'record drain 4',
      'systemctl --user kill --signal=KILL loopfactory-worker@2.service',
    ])
    expect(run.steps.indexOf('confirm drain 4')).toBeGreaterThan(
      run.steps.indexOf('systemctl --user kill --signal=KILL loopfactory-worker@2.service'),
    )
    expect(run.steps.indexOf('confirm drain 4')).toBeLessThan(
      run.steps.indexOf(
        'systemctl --user stop loopfactory-worker@1.service loopfactory-worker@2.service',
      ),
    )
    expect(run.steps.slice(-3)).toEqual(HEALTHY_RESTART)
  })

  it.each(['inactive', 'failed'])(
    'confirms the original invocation after a non-zero kill when the worker becomes %s',
    async (state) => {
      const run = deploy({
        served: [{ commit: TARGET }],
        busy: true,
        fails: 'systemctl --user kill',
        afterKill: ['ActiveState=deactivating\nMainPID=123', `MainPID=0\nActiveState=${state}`],
      })
      expect(await run.result).toMatchObject({ outcome: 'deployed', commitAfter: TARGET })
      expect(run.confirmed).toEqual(['1'.repeat(32)])
      expect(
        run.steps.filter((step) => step.includes('--property=ActiveState,MainPID')),
      ).toHaveLength(2)
    },
  )

  it.each([
    [true, 'ActiveState=deactivating\nMainPID=123'],
    [false, 'ActiveState=failed\nMainPID=123'],
    [true, 'ActiveState=inactive'],
    [false, 'ActiveState=inactive\nMainPID=0\nMainPID=123'],
  ] as const)('does not confirm an unverified kill (error %s, state %s)', async (error, state) => {
    const run = deploy({
      served: [],
      busy: true,
      fails: error ? 'systemctl --user kill' : undefined,
      afterKill: [state],
    })
    expect(await run.result).toMatchObject({
      outcome: 'failed',
      reason: expect.stringContaining('Could not drain workers'),
    })
    expect(run.confirmed).toEqual([])
    expect(run.steps.some((step) => step.startsWith('git checkout'))).toBe(false)
    expect(run.steps.at(-1)).toBe(RESTART[1])
  })

  it.each(['unknown', 'deactivating\nInvocationID=' + 'a'.repeat(32)])(
    'refuses inconsistent identity data before recording or killing workers (%s)',
    async (state) => {
      const finalState = `Id=loopfactory-worker@2.service\nActiveState=${state}\nMainPID=123\nInvocationID=${'b'.repeat(32)}`
      const run = deploy({ served: [{ commit: TARGET }], busy: true, finalState })
      expect(await run.result).toMatchObject({ outcome: 'failed' })
      expect(run.steps.some((step) => step.startsWith('record') || step.includes(' kill '))).toBe(
        false,
      )
      expect(run.steps.at(-1)).toBe(RESTART[1])
    },
  )

  it('restarts workers without killing them if the drain cannot be recorded', async () => {
    const run = deploy({ served: [], busy: true, recordFails: true })
    expect(await run.result).toMatchObject({
      outcome: 'failed',
      reason: expect.stringContaining('drain record failed'),
    })
    expect(run.steps.some((step) => step.includes(' kill '))).toBe(false)
    expect(run.steps.at(-1)).toBe(RESTART[1])
  })

  it.each(['moved', 'fetch', 'rev-parse', 'invalid'] as const)(
    'resumes workers without checkout when the post-drain tag check fails (%s)',
    async (afterDrain) => {
      const run = deploy({ served: [{ commit: TARGET }], busy: true, afterDrain })
      const result = await run.result
      expect(result).toMatchObject({
        outcome: afterDrain === 'moved' ? 'failed' : 'read_failed',
        commitAfter: BEFORE,
      })
      expect(result.reason).toContain(
        afterDrain === 'moved'
          ? 'points at'
          : afterDrain === 'invalid'
            ? 'could not read the tag'
            : 'remote unavailable',
      )
      expect(run.steps.filter((step) => step.startsWith('git fetch'))).toHaveLength(2)
      expect(run.steps.at(-1)).toBe(RESTART[1])
      expect(
        run.steps.some((step) => step.startsWith('git checkout') || step.startsWith('pnpm')),
      ).toBe(false)
    },
  )

  it('deploys nothing when the tag moved after its gate passed', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], tagged: 'c'.repeat(40) })
    expect(await run.result).toMatchObject({
      outcome: 'failed',
      commitAfter: BEFORE,
      reason: 'v0.31.0 points at cccccccccccc, not at bbbbbbbbbbbb, the commit its gate passed on',
    })
    expect(run.steps.some((step) => step.startsWith('git checkout'))).toBe(false)
  })

  it('rolls back to the commit served before when the health check never reports the tag, with no restore when nothing migrated', async () => {
    const run = deploy({ served: [{ commit: BEFORE }] })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', commitAfter: BEFORE, migrated: false })
    expect(result.reason).toMatch(/production serves commit aaaaaaaaaaaa, not v0\.31\.0/)
    expect(result.reason).toMatch(/production is back at aaaaaaaaaaaa$/)
    expect(run.steps.slice(DEPLOY_STEPS.length - 2)).toEqual([
      `git checkout --detach ${BEFORE}`,
      'pnpm install --frozen-lockfile',
      'pnpm build',
      ...HEALTHY_RESTART,
    ])
    expect(run.restore).not.toHaveBeenCalled()
  })

  it('restores the backup after a migration and restarts the server before resuming workers', async () => {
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
    expect(run.steps).toEqual([
      ...DEPLOY_STEPS.slice(0, -4),
      'count migrations: 81',
      RESTART[0],
      `git checkout --detach ${BEFORE}`,
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'systemctl --user stop loopfactory.service',
      `restore ${DUMP}`,
      ...HEALTHY_RESTART,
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
    expect(run.steps.slice(-3)).toEqual([`restore ${DUMP}`, ...RESTART])
  })

  it('reports both build failures when the deploy and rollback builds fail before migration', async () => {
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

  it('treats malformed tag output as a failed read before draining workers', async () => {
    const run = deploy({ served: [], tagged: 'invalid' })
    expect(await run.result).toMatchObject({ outcome: 'read_failed', commitAfter: BEFORE })
    expect(run.steps).toEqual(VERIFY_TAG)
  })

  it('reports a failed worker restart alongside a rejected post-drain tag', async () => {
    const run = deploy({ served: [], busy: true, afterDrain: 'moved', fails: RESTART[1] })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'failed', commitAfter: BEFORE })
    expect(result.reason).toContain('points at')
    expect(result.reason).toContain('could not restart the workers')
  })

  it('changes nothing when the tag cannot be fetched', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'git fetch' })
    expect(await run.result).toMatchObject({ outcome: 'read_failed', commitAfter: BEFORE })
    expect(run.steps).toHaveLength(1)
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
      'loopfactory-worker@1.service',
      'loopfactory-worker@2.service',
    ])
    expect(workerUnits('')).toEqual([])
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
    expect(await restoreDump(dumpFile(), 'factory', restoreIo, 7)).toBe('loopfactory_kept_7')
    expect(calls).toEqual([
      'postgres: create database loopfactory_restore_7',
      'pg_restore into loopfactory_restore_7',
      "postgres: select pg_terminate_backend(pid) from pg_stat_activity where datname = 'factory' and pid <> pg_backend_pid()",
      'postgres: alter database factory rename to loopfactory_kept_7',
      'postgres: alter database loopfactory_restore_7 rename to factory',
    ])
    expect(calls.some((call) => call.includes('drop'))).toBe(false)
  })

  it('never drops a database of the scratch name that it did not create', async () => {
    const { calls, restoreIo } = io({ refuse: 'create database loopfactory_restore_7' })
    await expect(restoreDump(dumpFile(), 'factory', restoreIo, 7)).rejects.toThrow(/refused/)
    expect(calls).toEqual(['postgres: create database loopfactory_restore_7'])
  })

  it('keeps every name it uses distinct from a production name of 63 characters', async () => {
    const long = 'f'.repeat(63)
    const { calls, restoreIo } = io()
    expect(await restoreDump(dumpFile(), long, restoreIo, 1_797_971_583_294)).toBe(
      'loopfactory_kept_1797971583294',
    )
    for (const name of ['loopfactory_restore_1797971583294', 'loopfactory_kept_1797971583294']) {
      expect(name.length).toBeLessThanOrEqual(63)
      expect(name).not.toBe(long)
    }
    expect(calls).toContain(
      `postgres: alter database ${long} rename to loopfactory_kept_1797971583294`,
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
    expect(calls.at(-1)).toBe(
      'postgres: drop database if exists loopfactory_restore_7 with (force)',
    )
  })

  it('leaves the production database in place when it cannot be set aside', async () => {
    const { calls, restoreIo } = io({
      refuse: 'alter database factory rename to loopfactory_kept_7',
    })
    await expect(restoreDump(dumpFile(), 'factory', restoreIo, 7)).rejects.toThrow(
      /could not be set aside, and was not touched/,
    )
    expect(calls.at(-1)).toBe(
      'postgres: drop database if exists loopfactory_restore_7 with (force)',
    )
  })

  it('puts the production database back when the restored one cannot take its place', async () => {
    const { calls, restoreIo } = io({
      refuse: 'alter database loopfactory_restore_7 rename to factory',
    })
    await expect(restoreDump(dumpFile(), 'factory', restoreIo, 7)).rejects.toThrow(/was put back/)
    expect(calls.at(-1)).toBe('postgres: alter database loopfactory_kept_7 rename to factory')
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
  it('uses the service port when no explicit health URL is set', async () => {
    const state = mkdtempSync(join(tmpdir(), 'self-deploy-state-'))
    await launchDeploy(
      { attemptId: 9, tag: 'v0.31.0', commit: TARGET, before: BEFORE },
      { stateDir: state, env: { PORT: '3100' } },
      async () => '',
    )
    expect(JSON.parse(readFileSync(join(state, 'attempt-9.json'), 'utf8')).healthUrl).toBe(
      'http://127.0.0.1:3100',
    )
  })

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
    expect(unit).toBe('loopfactory-self-deploy-v0.31.0')
    const planFile = join(state, 'attempt-9.json')
    expect(commands).toEqual([
      {
        command: 'systemd-run',
        cwd: '/home/factory/loopfactory',
        args: [
          '--user',
          '--unit=loopfactory-self-deploy-v0.31.0',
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

describe('one deadline for every worker', () => {
  it('rechecks worker identity after the last wait and excludes an independent crash', async () => {
    let now = 0
    const calls: string[][] = []
    const record = vi.fn(async () => async () => {})
    await drainWorkers(
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms
        },
        run: async (_, args) => {
          calls.push(args)
          if (args.includes('list-units')) return WORKERS
          if (args.includes('--property=Id,ActiveState,MainPID,InvocationID'))
            return [
              'Id=loopfactory-worker@1.service\nActiveState=failed\nMainPID=0',
              'Id=loopfactory-worker@2.service\nActiveState=deactivating\nMainPID=123\nInvocationID=' +
                'b'.repeat(32),
            ].join('\n\n')
          if (args.includes('--property=ActiveState,MainPID'))
            return 'ActiveState=failed\nMainPID=0'
          if (args.includes('show')) return 'deactivating\ndeactivating'
          return ''
        },
      },
      PLAN.dir,
      {},
      [],
      record,
    )
    expect(record).toHaveBeenCalledWith(expect.any(AbortSignal), ['b'.repeat(32)])
    expect(calls.find((args) => args.includes('kill'))).toEqual([
      '--user',
      'kill',
      '--signal=KILL',
      'loopfactory-worker@2.service',
    ])
  })

  it('refuses a worker identity shared by two units before either kill', async () => {
    let now = 0
    const calls: string[][] = []
    const record = vi.fn(async () => async () => {})
    await expect(
      drainWorkers(
        {
          now: () => now,
          sleep: async (ms) => {
            now += ms
          },
          run: async (_, args) => {
            calls.push(args)
            if (args.includes('list-units')) return WORKERS
            if (args.some((arg) => arg.includes('InvocationID')))
              return liveWorkers(args).replace('2'.repeat(32), '1'.repeat(32))
            return 'deactivating\ndeactivating'
          },
        },
        PLAN.dir,
        {},
        [],
        record,
      ),
    ).rejects.toThrow('Duplicate worker invocation')
    expect(record).not.toHaveBeenCalled()
    expect(calls.some((args) => args.includes('kill'))).toBe(false)
  })

  it('confirms a successful kill while another worker hangs and before restarting', async () => {
    vi.useFakeTimers()
    try {
      const events: string[] = []
      const done = expect(
        drainWorkers(
          {
            run: async (_, args) => {
              if (args.includes('list-units')) return WORKERS
              if (args.some((arg) => arg.includes('InvocationID'))) return liveWorkers(args)
              if (args.includes('--property=ActiveState,MainPID'))
                return 'ActiveState=failed\nMainPID=0'
              if (args.includes('show')) return 'deactivating\ndeactivating'
              if (args.includes('kill') && args.includes('loopfactory-worker@1.service'))
                return new Promise<string>(() => {})
              if (args.includes('restart')) events.push('restart')
              return ''
            },
          },
          PLAN.dir,
          {},
          [],
          async () => async (_, id) => {
            events.push(id)
          },
        ),
      ).rejects.toThrow('deadline')
      await vi.advanceTimersByTimeAsync(DRAIN_MS)
      await done
      expect(events).toEqual(['2'.repeat(32), 'restart'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts discovery and stop time against the grace period and kills both remaining workers together', async () => {
    let now = 0
    const calls: string[] = []
    const deps = {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms
      },
      run: async (_: string, args: string[]) => {
        calls.push(args.join(' '))
        if (args.includes('list-units')) {
          now += 60000
          return WORKERS
        }
        if (args.includes('--property=ActiveState,MainPID')) return 'ActiveState=failed\nMainPID=0'
        if (args.includes('show')) return 'deactivating\ndeactivating'
        now += 2000
        return ''
      },
    }
    await drainWorkers(deps, PLAN.dir, {}, [])
    expect(now).toBeLessThanOrEqual(DRAIN_MS)
    expect(calls.filter((call) => call.includes(' kill '))).toEqual([
      '--user kill --signal=KILL loopfactory-worker@1.service',
      '--user kill --signal=KILL loopfactory-worker@2.service',
    ])
  })
  it.each([
    'list-units',
    'stop',
    'show',
    'record',
    'kill',
    '--property=ActiveState,MainPID',
    'confirm',
  ])('bounds a hung %s command', async (hung) => {
    vi.useFakeTimers()
    try {
      const deps = {
        run: async (_: string, args: string[]) => {
          if (args.includes(hung)) return new Promise<string>(() => {})
          if (args.includes('list-units')) return WORKERS
          if (args.some((arg) => arg.includes('InvocationID'))) return liveWorkers(args)
          if (args.includes('--property=ActiveState,MainPID'))
            return 'ActiveState=failed\nMainPID=0'
          return 'active\nactive'
        },
      }
      const done = expect(
        drainWorkers(deps, PLAN.dir, {}, [], async () => {
          if (hung === 'record') await new Promise<void>(() => {})
          return async () => {
            if (hung === 'confirm') await new Promise<void>(() => {})
          }
        }),
      ).rejects.toThrow('deadline')
      await vi.advanceTimersByTimeAsync(DRAIN_MS)
      await done
    } finally {
      vi.useRealTimers()
    }
  })
})

it('includes hung polling and recovery commands in the drain deadline', async () => {
  vi.useFakeTimers()
  try {
    const stalled = () => new Promise<never>(() => {})
    const run = vi.fn(async (_: string, args: string[]) => {
      if (args.includes('list-units')) return WORKERS
      if (args.includes('restart')) return stalled()
      return 'deactivating\ndeactivating'
    })
    const failure = expect(drainWorkers({ run, sleep: stalled }, PLAN.dir, {}, [])).rejects.toThrow(
      'worker restart failed',
    )
    await vi.advanceTimersByTimeAsync(DRAIN_MS)
    await failure
    expect(run.mock.calls.at(-1)?.[1]).toContain('restart')
  } finally {
    vi.useRealTimers()
  }
})

it('replaces a pending restart and drains an already deactivating worker before checkout', async () => {
  const worker = 'loopfactory-worker@8.service'
  const calls: string[] = []
  let restart = true
  let time = 0
  const result = await runDeploy(
    PLAN,
    {
      recordDrain: async () => async () => {},
      now: () => time,
      sleep: async (ms) => {
        time += ms
      },
      run: async (command, args) => {
        const line = [command, ...args].join(' ')
        calls.push(line)
        if (args.includes('rev-parse')) return TARGET
        if (args.includes('list-units'))
          return line.includes('deactivating')
            ? worker + ' loaded deactivating stop-sigterm worker'
            : ''
        if (args.includes('stop') && args.includes(worker) && args.includes('--job-mode=replace'))
          restart = false
        if (line.includes('InvocationID')) return liveWorkers(args)
        if (args.includes('--property=ActiveState,MainPID')) return 'ActiveState=failed\nMainPID=0'
        if (args.includes('show')) return 'deactivating'
        if (args.includes('backup')) return JSON.stringify({ event: 'backup', path: DUMP })
        return ''
      },
      served: async () => ({ commit: TARGET }),
      migrations: async () => 80,
      restore: async () => '',
    },
    {},
  )
  expect(restart).toBe(false)
  expect(result.outcome).toBe('deployed')
  expect(time).toBeGreaterThan(0)
  expect(time).toBeLessThanOrEqual(DRAIN_MS)
  const stopped = calls.indexOf('systemctl --user stop ' + worker)
  expect(calls).toContain('systemctl --user kill --signal=KILL ' + worker)
  expect(stopped).toBeGreaterThan(calls.indexOf('systemctl --user kill --signal=KILL ' + worker))
  expect(stopped).toBeLessThan(calls.indexOf('git checkout --detach ' + TARGET))
  expect(calls.at(-1)).toBe('systemctl --user restart --no-block ' + worker)
})
