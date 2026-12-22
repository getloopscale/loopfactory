import { describe, expect, it, vi } from 'vitest'

import type { Served } from '../release-check/staging'

import { backupPath, runDeploy, type DeployDeps, type DeployPlan } from './deploy'

const BEFORE = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const DUMP = '/home/factory/backups/aifactory/factory-20261222-100000.dump'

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
  /** The migrations the release adds (the output of the `git diff`). */
  migrations?: string
  /** A command that fails: its words, joined by spaces, start with this. */
  fails?: string
}

function deploy(setup: Setup) {
  const commands: string[] = []
  let clock = 0
  const answers = [...setup.served]
  const restore = vi.fn(async () => {})
  const deps: DeployDeps = {
    run: async (command, args) => {
      const line = [command, ...args].join(' ')
      commands.push(line)
      if (setup.fails && line.startsWith(setup.fails)) throw new Error(`${setup.fails} broke`)
      if (line.startsWith('git rev-parse')) return `${TARGET}\n`
      if (line.startsWith('git diff')) return setup.migrations ?? ''
      if (line === 'pnpm backup')
        return `> aifactory@0.2.0 backup\n${JSON.stringify({ event: 'backup', path: DUMP, pruned: [] })}\n`
      return ''
    },
    served: async () => (answers.length > 1 ? answers.shift()! : answers[0]),
    restore,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
  }
  return { commands, restore, result: runDeploy(PLAN, deps, {}) }
}

const DEPLOY_STEPS = [
  'git fetch --force origin refs/tags/v0.31.0:refs/tags/v0.31.0',
  'git rev-parse refs/tags/v0.31.0^{commit}',
  'git checkout --detach refs/tags/v0.31.0^{commit}',
  `git diff --name-only --diff-filter=A ${BEFORE} ${TARGET} -- drizzle/*.sql`,
  'pnpm install --frozen-lockfile',
  'pnpm build',
  'pnpm backup',
  'pnpm db:migrate',
  'systemctl --user restart aifactory.service',
  'systemctl --user restart --no-block aifactory-worker@*.service',
]

describe('runDeploy (#1188)', () => {
  it('fetches, checks out, installs, builds, backs up, migrates, restarts and sees the tag served', async () => {
    const run = deploy({ served: [{ commit: BEFORE }, { commit: TARGET }] })
    expect(await run.result).toEqual({
      outcome: 'deployed',
      reason: 'production serves v0.31.0 (bbbbbbbbbbbb)',
      commitAfter: TARGET,
      migrated: false,
      backup: DUMP,
    })
    expect(run.commands).toEqual(DEPLOY_STEPS)
    expect(run.restore).not.toHaveBeenCalled()
  })

  it('rolls back to the commit served before when the health check never reports the tag', async () => {
    // Production keeps serving the old commit through the wait, so the rollback finds it at once.
    const run = deploy({ served: [{ commit: BEFORE }] })
    const result = await run.result
    expect(result).toMatchObject({
      outcome: 'rolled_back',
      commitAfter: BEFORE,
      migrated: false,
      backup: DUMP,
    })
    expect(result.reason).toMatch(/production serves commit aaaaaaaaaaaa, not v0\.31\.0/)
    expect(result.reason).toMatch(/production is back at aaaaaaaaaaaa$/)
    expect(run.commands.slice(DEPLOY_STEPS.length)).toEqual([
      `git checkout --detach ${BEFORE}`,
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'systemctl --user restart aifactory.service',
      'systemctl --user restart --no-block aifactory-worker@*.service',
    ])
    expect(run.restore).not.toHaveBeenCalled()
  })

  it('restores the backup on a rollback only when the release brought a migration', async () => {
    const run = deploy({
      served: [
        { error: 'connection refused' },
        { error: 'connection refused' },
        { commit: BEFORE },
      ],
      migrations: 'drizzle/0084_self_deploy.sql\n',
    })
    const result = await run.result
    expect(result).toMatchObject({ outcome: 'rolled_back', migrated: true, backup: DUMP })
    expect(result.reason).toMatch(/the backup was restored/)
    expect(run.restore).toHaveBeenCalledWith(DUMP)
    const stop = run.commands.indexOf(
      'systemctl --user stop aifactory.service aifactory-worker@*.service',
    )
    expect(stop).toBeGreaterThan(run.commands.indexOf(`git checkout --detach ${BEFORE}`))
  })

  it('rolls back a build that failed, with no restore since nothing migrated', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'pnpm build' })
    const result = await run.result
    expect(result.outcome).toBe('failed')
    // The rollback's own build fails the same way, so the failure says both.
    expect(result.reason).toMatch(
      /the build of v0\.31\.0 failed: pnpm build broke; the rollback failed/,
    )
    expect(run.commands).not.toContain('pnpm db:migrate')
    expect(run.restore).not.toHaveBeenCalled()
  })

  it('changes nothing when the tag cannot be fetched', async () => {
    const run = deploy({ served: [{ commit: BEFORE }], fails: 'git fetch' })
    expect(await run.result).toMatchObject({ outcome: 'failed', commitAfter: BEFORE })
    expect(run.commands).toHaveLength(1)
  })

  it('reports a rollback that did not come back as failed', async () => {
    const run = deploy({ served: [{ error: 'connection refused' }] })
    const result = await run.result
    expect(result.outcome).toBe('failed')
    expect(result.reason).toMatch(/the rollback did not come back/)
  })
})

describe('backupPath', () => {
  it('reads the path of the dump from what pnpm backup printed', () => {
    expect(backupPath(`> backup\n${JSON.stringify({ event: 'backup', path: DUMP })}\n`)).toBe(DUMP)
    expect(backupPath('nothing')).toBeNull()
  })
})
