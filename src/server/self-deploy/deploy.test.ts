import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { Served } from '../dogfood/staging'

import {
  readResult,
  selfDeploy,
  SERVICE,
  WORKERS,
  writeResult,
  type DeployDeps,
  type DeployPlan,
} from './deploy'

const BEFORE = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)

const plan: DeployPlan = {
  attemptId: 4,
  tag: 'v1.2.0',
  sha: TARGET,
  before: BEFORE,
  root: '/home/factory/loopfactory',
  remote: 'origin',
  resultFile: '/tmp/unused',
}

/**
 * A host that logs each command and the backup and restore calls. `fails` names a command (its words joined)
 * that fails the first time it runs; `tagAt` is what the tag resolves to; `serves` says what `/api/health` answers after each restart.
 */
function host(
  options: { fails?: string; tagAt?: string; serves?: (restarts: number) => Served } = {},
) {
  const calls: string[] = []
  let restarts = 0
  let failed = false
  let clock = 0
  const deps: DeployDeps = {
    env: {},
    run: async (command, args) => {
      const line = [command, ...args].join(' ')
      calls.push(line)
      if (options.fails && line.startsWith(options.fails) && !failed) {
        failed = true
        throw new Error(`${command} failed`)
      }
      if (line.startsWith('git rev-parse')) return `${options.tagAt ?? TARGET}\n`
      if (line === `systemctl --user restart ${SERVICE}`) restarts++
      return ''
    },
    served: async () => (options.serves ?? (() => ({ commit: TARGET })))(restarts),
    backup: async () => {
      calls.push('backup')
      return '/backups/factory-20261222-100000.dump'
    },
    restore: async (dump) => {
      calls.push(`restore ${dump}`)
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    waitMs: 10_000,
  }
  return { calls, deps }
}

const FORWARD = [
  `git fetch --force origin refs/tags/v1.2.0:refs/tags/v1.2.0`,
  `git rev-parse refs/tags/v1.2.0^{commit}`,
  `git checkout --detach ${TARGET}`,
  'pnpm install --frozen-lockfile',
  'pnpm build',
  'backup',
  'pnpm db:migrate',
  `systemctl --user restart ${SERVICE}`,
  `systemctl --user restart --no-block ${WORKERS}`,
]

describe('the deploy of production to a release (#1188)', () => {
  it('checks the tag out detached, installs, builds, backs up, migrates and restarts, in that order', async () => {
    const { calls, deps } = host()
    expect(await selfDeploy(plan, deps)).toEqual({
      attemptId: 4,
      outcome: 'deployed',
      after: TARGET,
      reason: 'production serves v1.2.0',
    })
    expect(calls).toEqual(FORWARD)
  })

  it('rolls back to the commit served before, restoring the backup, when health never reports the tag', async () => {
    // Health serves the old commit until the rollback restarted it a second time.
    const { calls, deps } = host({
      serves: (restarts) => ({ commit: restarts >= 2 ? BEFORE : null }),
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/production did not serve v1.2.0 in time/)
    expect(result.reason).toMatch(/database restored from \/backups\/factory-20261222-100000\.dump/)
    expect(calls.slice(FORWARD.length)).toEqual([
      `git checkout --detach ${BEFORE}`,
      'pnpm install --frozen-lockfile',
      'pnpm build',
      `systemctl --user stop ${SERVICE} ${WORKERS}`,
      'restore /backups/factory-20261222-100000.dump',
      `systemctl --user restart ${SERVICE}`,
      `systemctl --user restart --no-block ${WORKERS}`,
    ])
  })

  it('restores nothing when it failed before the migrations, and still goes back to the old build', async () => {
    const { calls, deps } = host({ fails: 'pnpm build', serves: () => ({ commit: BEFORE }) })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/the build of v1.2.0 failed/)
    expect(calls.some((c) => c.startsWith('restore'))).toBe(false)
    expect(calls).not.toContain('pnpm db:migrate')
    expect(calls).toContain(`git checkout --detach ${BEFORE}`)
  })

  it('restores the backup when a migration failed half way', async () => {
    const { calls, deps } = host({ fails: 'pnpm db:migrate', serves: () => ({ commit: BEFORE }) })
    expect(await selfDeploy(plan, deps)).toMatchObject({ outcome: 'rolled_back' })
    expect(calls).toContain('restore /backups/factory-20261222-100000.dump')
  })

  it('changes nothing when the tag no longer points at the commit its round tested', async () => {
    const { calls, deps } = host({ tagAt: 'c'.repeat(40) })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: BEFORE })
    expect(result.reason).toMatch(/nothing changed/)
    expect(calls).toEqual(FORWARD.slice(0, 2))
  })

  it('fails with both reasons when the rollback fails too', async () => {
    const { deps } = host({ serves: () => ({ error: 'connection refused' }) })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: null })
    expect(result.reason).toMatch(/did not serve v1.2.0 in time: \/api\/health did not answer/)
    expect(result.reason).toMatch(/the rollback to a+ failed too/)
  })
})

describe('the result a deploy leaves for the cron', () => {
  it('is read back as written, and is nothing while the deploy runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'self-deploy-'))
    const file = join(dir, 'state', '4.result.json')
    expect(readResult(file, 4)).toBeUndefined()
    const result = { attemptId: 4, outcome: 'deployed' as const, after: TARGET, reason: 'ok' }
    writeResult(file, result)
    expect(readResult(file, 4)).toEqual(result)
  })

  it('is a failure when the file is not a result of this attempt', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'self-deploy-')), 'r.json')
    writeFileSync(file, 'not json')
    expect(readResult(file, 4)).toMatchObject({ attemptId: 4, outcome: 'failed' })
    writeFileSync(file, JSON.stringify({ attemptId: 5, outcome: 'deployed', reason: 'x' }))
    expect(readResult(file, 4)).toMatchObject({ outcome: 'failed' })
  })
})
