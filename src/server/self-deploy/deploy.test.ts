import { describe, expect, it, vi } from 'vitest'

import type { Served } from '../release-check/staging'

import { backupPath, runDeploy, workerUnits, type DeployDeps, type DeployPlan } from './deploy'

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
  served: Served[]
  /** The counts of applied migrations, read before and after `db:migrate`; an Error is a read that fails. */
  migrations?: (number | Error)[]
  /** A command that fails: its words, joined by spaces, start with this. */
  fails?: string
  /** What the tag points at once fetched. */
  tagged?: string
}

function deploy(setup: Setup) {
  const steps: string[] = []
  let clock = 0
  const answers = [...setup.served]
  const counts = [...(setup.migrations ?? [80, 80])]
  const deps: DeployDeps = {
    run: async (command, args) => {
      const line = [command, ...args].join(' ')
      steps.push(line)
      if (setup.fails && line.startsWith(setup.fails)) throw new Error(`${setup.fails} broke`)
      if (line.startsWith('systemctl --user list-units')) return WORKERS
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
    }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
  }
  return { steps, restore: deps.restore, result: runDeploy(PLAN, deps, {}) }
}

const RESTART = [
  'systemctl --user restart aifactory.service',
  'systemctl --user restart --no-block aifactory-worker@1.service aifactory-worker@2.service',
]

const DEPLOY_STEPS = [
  'systemctl --user list-units --plain --no-legend --state=active aifactory-worker@*.service',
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

  it('deploys nothing when the tag moved after its round passed', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], tagged: 'c'.repeat(40) })
    expect(await run.result).toMatchObject({
      outcome: 'failed',
      commitAfter: BEFORE,
      reason: 'v0.31.0 points at cccccccccccc, not at bbbbbbbbbbbb, the commit its round passed on',
    })
    expect(run.steps.some((step) => step.startsWith('git checkout'))).toBe(false)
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
    expect(result.reason).toMatch(/the backup was restored$/)
    expect(run.steps.slice(DEPLOY_STEPS.length)).toEqual([
      `git checkout --detach ${BEFORE}`,
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'systemctl --user stop aifactory.service aifactory-worker@1.service aifactory-worker@2.service',
      `restore ${DUMP}`,
      ...RESTART,
    ])
  })

  it('does not restore after a migration that failed and changed nothing', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'pnpm db:migrate' })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', migrated: false })
    expect(result.reason).toMatch(/^the migrations of v0\.31\.0 failed: pnpm db:migrate broke/)
    expect(run.restore).not.toHaveBeenCalled()
  })

  it('restores when whether a migration ran could not be read', async () => {
    const run = deploy({
      served: [{ commit: BEFORE }],
      migrations: [80, new Error('psql: connection refused')],
    })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', migrated: true })
    expect(result.reason).toMatch(/could not be read: psql: connection refused/)
    expect(run.restore).toHaveBeenCalledWith(DUMP)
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

  it('changes nothing when the tag cannot be fetched', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'git fetch' })
    expect(await run.result).toMatchObject({ outcome: 'failed', commitAfter: BEFORE })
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
  })
})
