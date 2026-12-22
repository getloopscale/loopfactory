import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { Served } from '../dogfood/staging'

import {
  PRODUCTION_URL,
  readResult,
  resolveProduction,
  selfDeploy,
  SERVICE,
  WORKER_PATTERN,
  workerUnits,
  writeResult,
  type DeployDeps,
  type DeployPlan,
} from './deploy'

const BEFORE = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const PROBE = 'http://127.0.0.1:3099'
const DUMP = '/backups/factory-20261222-100000.dump'
const W1 = 'aifactory-worker@1.service'
const W2 = 'aifactory-worker@2.service'

const plan: DeployPlan = {
  attemptId: 4,
  tag: 'v1.2.0',
  sha: TARGET,
  before: BEFORE,
  root: '/home/factory/loopfactory',
  remote: 'origin',
  resultFile: '/tmp/unused',
}

type Options = {
  /** A command (its words joined) that fails the first time it runs. */
  fails?: string
  tagAt?: string
  /** The busy counts read one after the other; 0 once they run out. */
  busy?: number[]
  /** What `/api/health` at `url` answers; by default whatever was last checked out, once started. */
  serves?: (url: string, checkedOut: string) => Served
}

/**
 * A host that logs each command, the backup, the restore and the probe. Its systemd lists the two workers only while
 * they run: once stopped they are unloaded, as instances of a template may be, so a pattern would find none.
 */
function host(options: Options = {}) {
  const calls: string[] = []
  let failed = false
  let clock = 0
  let checkedOut = BEFORE
  let workersRunning = true
  const busy = [...(options.busy ?? [])]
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
      if (line.startsWith('git checkout --detach ')) checkedOut = args.at(-1)!
      if (line.includes('list-units'))
        return workersRunning
          ? `${W1} loaded active running worker 1\n${W2} loaded active running worker 2\n`
          : ''
      if (line.startsWith('systemctl --user stop') && line.includes(W1)) workersRunning = false
      return ''
    },
    served: async (url) =>
      options.serves ? options.serves(url, checkedOut) : { commit: checkedOut },
    busyTasks: async () => busy.shift() ?? 0,
    backup: async () => {
      calls.push('backup')
      return DUMP
    },
    restore: async (dump) => {
      calls.push(`restore ${dump}`)
    },
    probe: async () => {
      calls.push('probe start')
      return {
        url: PROBE,
        stop: async () => {
          calls.push('probe stop')
        },
      }
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    waitMs: 10_000,
  }
  return { calls, deps }
}

const LIST = `systemctl --user list-units --plain --no-legend --state=active,activating,reloading ${WORKER_PATTERN}`
const QUIESCE = [
  `git fetch --force origin refs/tags/v1.2.0:refs/tags/v1.2.0`,
  `git rev-parse refs/tags/v1.2.0^{commit}`,
  LIST,
  `systemctl --user stop ${W1} ${W2}`,
  `systemctl --user stop ${SERVICE}`,
]
const FORWARD = [
  ...QUIESCE,
  `git checkout --detach ${TARGET}`,
  'pnpm install --frozen-lockfile',
  'pnpm build',
  'backup',
  'pnpm db:migrate',
  'pnpm run --if-present db:check',
  'probe start',
  'probe stop',
]
const START = [`systemctl --user start ${SERVICE}`, `systemctl --user start ${W1} ${W2}`]

/** Nothing that writes runs between the backup and the restore (or the end, when nothing was restored). */
const startsBetween = (calls: string[], from: string, to: string) => {
  const a = calls.indexOf(from)
  const b = calls.indexOf(to) === -1 ? calls.length : calls.indexOf(to)
  return calls.slice(a, b).filter((c) => c.startsWith('systemctl --user start'))
}

describe('the deploy of production to a release (#1188)', () => {
  it('stops the writers, checks out, installs, builds, backs up, migrates, probes, then starts them again', async () => {
    const { calls, deps } = host()
    expect(await selfDeploy(plan, deps)).toEqual({
      attemptId: 4,
      outcome: 'deployed',
      after: TARGET,
      reason: 'production serves v1.2.0',
    })
    expect(calls).toEqual([...FORWARD, ...START])
  })

  it('starts nothing that writes until the probe on its own port served the release', async () => {
    const urls: string[] = []
    const { calls, deps } = host({
      serves: (url, checkedOut) => {
        urls.push(url)
        return { commit: checkedOut }
      },
    })
    await selfDeploy(plan, deps)
    expect(startsBetween(calls, 'backup', 'probe stop')).toEqual([])
    expect(urls[0]).toBe(PROBE)
    expect(urls.at(-1)).toBe(PRODUCTION_URL)
  })

  it('defers, changing nothing, when a task arrived after the decision and was still busy once the workers stopped', async () => {
    const { calls, deps } = host({ busy: [0, 1] })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'deferred', after: BEFORE })
    expect(result.reason).toMatch(/1 task\(s\) still in a stage a restart would cut/)
    expect(calls).toEqual([...QUIESCE, ...START])
  })

  it('defers without stopping anything when a task is busy at the start', async () => {
    const { calls, deps } = host({ busy: [2] })
    expect(await selfDeploy(plan, deps)).toMatchObject({ outcome: 'deferred' })
    expect(calls).toEqual(QUIESCE.slice(0, 2))
  })

  it('starts again the very workers it stopped, though a pattern no longer finds them', async () => {
    const { calls, deps } = host({ busy: [0, 1] })
    await selfDeploy(plan, deps)
    expect(calls.filter((c) => c === LIST)).toHaveLength(1)
    expect(calls.at(-1)).toBe(`systemctl --user start ${W1} ${W2}`)
    expect(workerUnits(`${W1} loaded active running x\nnot-a-worker.service x\n`)).toEqual([W1])
  })

  it('rolls back to the commit served before, restoring the backup before any writer starts, when the probe never serves the release', async () => {
    const { calls, deps } = host({
      serves: (url, checkedOut) => ({ commit: url === PROBE ? null : checkedOut }),
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/the new build did not serve v1.2.0 in time/)
    expect(result.reason).toMatch(/database restored from \/backups\/factory-20261222-100000\.dump/)
    expect(calls.slice(FORWARD.length)).toEqual([
      `git checkout --detach ${BEFORE}`,
      'pnpm install --frozen-lockfile',
      'pnpm build',
      `restore ${DUMP}`,
      ...START,
    ])
    expect(startsBetween(calls, 'backup', `restore ${DUMP}`)).toEqual([])
  })

  it('restores nothing when it failed before the migrations, and still goes back to the old build', async () => {
    const { calls, deps } = host({ fails: 'pnpm build' })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/the build of v1.2.0 failed/)
    expect(calls).not.toContain('backup')
    expect(calls.some((c) => c.startsWith('restore'))).toBe(false)
    expect(calls).toContain(`git checkout --detach ${BEFORE}`)
    expect(calls.slice(-2)).toEqual(START)
  })

  it('restores the backup when a migration failed half way', async () => {
    const { calls, deps } = host({ fails: 'pnpm db:migrate' })
    expect(await selfDeploy(plan, deps)).toMatchObject({ outcome: 'rolled_back' })
    expect(calls).toContain(`restore ${DUMP}`)
  })

  it('keeps the database once production ran on it, and still takes the code back, when the server does not come up', async () => {
    const { calls, deps } = host({
      serves: (url, checkedOut) =>
        url === PRODUCTION_URL && checkedOut === TARGET ? { commit: null } : { commit: checkedOut },
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/production did not serve b{40}/)
    expect(result.reason).toMatch(/database kept as migrated/)
    expect(calls.some((c) => c.startsWith('restore'))).toBe(false)
    expect(calls).toContain(`systemctl --user stop ${SERVICE} ${W1} ${W2}`)
  })

  it('changes nothing when the tag no longer points at the commit its round tested', async () => {
    const { calls, deps } = host({ tagAt: 'c'.repeat(40) })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: BEFORE })
    expect(result.reason).toMatch(/nothing changed/)
    expect(calls).toEqual(QUIESCE.slice(0, 2))
  })

  it('fails with both reasons when the rollback fails too', async () => {
    const { deps } = host({ serves: () => ({ error: 'connection refused' }) })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: null })
    expect(result.reason).toMatch(/did not serve v1.2.0 in time: .*did not answer/)
    expect(result.reason).toMatch(/the rollback to a+ failed too/)
  })
})

describe("production's environment, checked before anything changes", () => {
  const SHOWN =
    'PATH=/usr/bin FACTORY_SERVER_ONLY=1 NODE_ENV=production DATABASE_URL=postgres://factory:factory@localhost:54329/factory\n'
  const resolve = (envFile: string | undefined, published = '0.0.0.0:54329\n[::]:54329\n') => {
    const calls: string[] = []
    return {
      calls,
      done: resolveProduction(
        async (command, args) => {
          calls.push([command, ...args].join(' '))
          return command === 'systemctl' ? SHOWN : published
        },
        '/srv/factory',
        { HOME: '/home/factory' },
        () => envFile,
      ),
    }
  }

  it("takes the service's own DATABASE_URL when .env.local sets none, as the unit does", async () => {
    const { calls, done } = resolve('FACTORY_SELF_DEPLOY_MODE=auto\n')
    const { env, backups } = await done
    expect(env.DATABASE_URL).toBe('postgres://factory:factory@localhost:54329/factory')
    expect(env.FACTORY_SELF_DEPLOY_MODE).toBe('auto')
    expect(backups).toMatchObject({
      db: 'factory',
      user: 'factory',
      container: 'aifactory-postgres-1',
    })
    expect(calls).toEqual([
      `systemctl --user show ${SERVICE} -p Environment --value`,
      'docker port aifactory-postgres-1 5432/tcp',
    ])
  })

  it('lets .env.local win over the service, and accepts it when the backup addresses the same database', async () => {
    const { env } = await resolve(
      'DATABASE_URL=postgres://ops:x@127.0.0.1:54330/prod\nBACKUP_DB=prod\nBACKUP_PG_USER=ops\n',
      '0.0.0.0:54330\n',
    ).done
    expect(env.DATABASE_URL).toBe('postgres://ops:x@127.0.0.1:54330/prod')
  })

  it('refuses when the migrations would reach another database than the one backed up and restored', async () => {
    await expect(
      resolve('DATABASE_URL=postgres://factory:x@localhost:54329/other\n').done,
    ).rejects.toThrow(/names the database other, the backup dumps factory/)
    await expect(
      resolve('DATABASE_URL=postgres://ops:x@localhost:54329/factory\n').done,
    ).rejects.toThrow(/connects as ops, the backup as factory/)
    await expect(
      resolve('DATABASE_URL=postgres://factory:x@db.example.com:54329/factory\n').done,
    ).rejects.toThrow(/is on db.example.com/)
    await expect(resolve(undefined, '0.0.0.0:5432\n').done).rejects.toThrow(
      /at port 54329, the container aifactory-postgres-1 publishes 5432/,
    )
  })
})

describe('the result a deploy leaves for the cron', () => {
  it('is read back as written, and is nothing while the deploy runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'self-deploy-'))
    const file = join(dir, 'state', '4.result.json')
    expect(readResult(file, 4)).toBeUndefined()
    const result = { attemptId: 4, outcome: 'deferred' as const, after: BEFORE, reason: 'busy' }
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
