import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { Served } from '../dogfood/staging'

import {
  newestReleaseQuery,
  releasesQuery,
  PRODUCTION_URL,
  readResult,
  resolveProduction,
  selfDeploy,
  SERVICE,
  supersededBy,
  TUNNEL,
  WORKER_PATTERN,
  writerUnits,
  writeResult,
  type DeployDeps,
  type DeployPlan,
} from './deploy'

const BEFORE = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const DUMP = '/backups/factory-20261222-100000.dump'
const W1 = 'aifactory-worker@1.service'
const W2 = 'aifactory-worker@2.service'

const plan: DeployPlan = {
  attemptId: 4,
  repository: 'getloopscale/loopfactory',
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
  /** What `superseded` answers, one read after the other; nothing once they run out. */
  superseded?: (string | undefined)[]
  /** What `/api/health` answers; by default what was last checked out, while the server runs. */
  serves?: (checkedOut: string) => Served
  /** How long each health read takes, on the fake clock. */
  readMs?: (checkedOut: string) => number
  /** The limit each health read was given. */
  limits?: number[]
}

/**
 * A host that logs each command, the gate, the backup and the restore. Its systemd lists the workers and the tunnel
 * only while they run: once stopped they are unloaded, as instances of a template may be, so a pattern would find
 * none. Each logged `start` of the server says whether the gate was shut then.
 */
function host(options: Options = {}) {
  const calls: string[] = []
  const urls = new Set<string>()
  let failed = false
  let clock = 0
  let checkedOut = BEFORE
  let othersRunning = true
  let shut = false
  const busy = [...(options.busy ?? [])]
  const superseded = [...(options.superseded ?? [])]
  const deps: DeployDeps = {
    env: {},
    run: async (command, args) => {
      const line = [command, ...args].join(' ')
      calls.push(
        line === `systemctl --user start ${SERVICE}` && shut ? `${line} (gate shut)` : line,
      )
      if (options.fails && line.startsWith(options.fails) && !failed) {
        failed = true
        throw new Error(`${command} failed`)
      }
      if (line.startsWith('git rev-parse')) return `${options.tagAt ?? TARGET}\n`
      if (line.startsWith('git checkout --detach ')) checkedOut = args.at(-1)!
      if (line.includes('list-units'))
        return othersRunning
          ? `${W1} loaded active running worker 1\n${W2} loaded active running worker 2\n${TUNNEL} loaded active running tunnel\n`
          : ''
      if (line.startsWith('systemctl --user stop') && line.includes(W1)) othersRunning = false
      return ''
    },
    served: async (url, limitMs) => {
      urls.add(url)
      options.limits?.push(limitMs)
      clock += options.readMs?.(checkedOut) ?? 0
      return options.serves ? options.serves(checkedOut) : { commit: checkedOut }
    },
    busyTasks: async () => busy.shift() ?? 0,
    superseded: async () => superseded.shift(),
    gate: {
      shut: () => {
        shut = true
        calls.push('gate shut')
      },
      open: () => {
        shut = false
        calls.push('gate open')
      },
    },
    backup: async () => {
      calls.push('backup')
      return DUMP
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
  return { calls, deps, urls }
}

const LIST = `systemctl --user list-units --plain --no-legend --state=active,activating,reloading ${WORKER_PATTERN} ${TUNNEL}`
const OTHERS = `${W1} ${W2} ${TUNNEL}`
const QUIESCE = [
  `git fetch --force origin refs/tags/v1.2.0:refs/tags/v1.2.0`,
  `git rev-parse refs/tags/v1.2.0^{commit}`,
  LIST,
  `systemctl --user stop ${OTHERS}`,
  `systemctl --user stop ${SERVICE}`,
  'gate shut',
]
const BUILD = [
  `git checkout --detach ${TARGET}`,
  'pnpm install --frozen-lockfile',
  'pnpm build',
  'backup',
  'pnpm db:migrate',
  'pnpm run --if-present db:check',
  `systemctl --user start ${SERVICE} (gate shut)`,
]
const REOPEN = ['gate open', `systemctl --user start ${OTHERS}`]
const ROLLBACK = [
  `systemctl --user stop ${SERVICE}`,
  `git checkout --detach ${BEFORE}`,
  'pnpm install --frozen-lockfile',
  'pnpm build',
]

/** Every start of a writer (the server ungated, the workers, the tunnel) between two calls of the log. */
const writersBetween = (calls: string[], from: string, to: string) => {
  const a = calls.indexOf(from)
  const b = calls.indexOf(to) === -1 ? calls.length : calls.indexOf(to)
  return calls
    .slice(a, b)
    .filter((c) => c.startsWith('systemctl --user start') && !c.endsWith('(gate shut)'))
}

describe('the deploy of production to a release (#1188)', () => {
  it('stops the writers and shuts the gate, builds, backs up, migrates, and opens it once production serves the release', async () => {
    const { calls, deps, urls } = host()
    expect(await selfDeploy(plan, deps)).toEqual({
      attemptId: 4,
      outcome: 'deployed',
      after: TARGET,
      reason: 'production serves v1.2.0',
    })
    expect(calls).toEqual([...QUIESCE, ...BUILD, ...REOPEN])
    expect([...urls]).toEqual([PRODUCTION_URL])
  })

  it('rolls back and restores the exact backup when production never serves the release, with nothing writing since the backup', async () => {
    const { calls, deps } = host({
      serves: (checkedOut) => ({ commit: checkedOut === TARGET ? null : checkedOut }),
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/production did not serve v1.2.0 in time/)
    expect(result.reason).toMatch(/database restored from \/backups\/factory-20261222-100000\.dump/)
    expect(calls.slice(QUIESCE.length + BUILD.length)).toEqual([
      ...ROLLBACK,
      `restore ${DUMP}`,
      `systemctl --user start ${SERVICE} (gate shut)`,
      ...REOPEN,
    ])
    expect(writersBetween(calls, 'backup', `restore ${DUMP}`)).toEqual([])
    expect(calls.indexOf('gate open')).toBeGreaterThan(calls.indexOf(`restore ${DUMP}`))
  })

  it('rolls back when the release answers only after HEALTH_WAIT_MS, never accepting a late answer', async () => {
    // The fake's wait is 10 s: the first read on the release ends at 10.001 s, with the right commit.
    const limits: number[] = []
    const { calls, deps } = host({
      readMs: (checkedOut) => (checkedOut === TARGET ? 10_001 : 0),
      limits,
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/answered only after the wait/)
    expect(calls).toContain(`restore ${DUMP}`)
    expect(writersBetween(calls, 'backup', `restore ${DUMP}`)).toEqual([])
    // Each read is given no more than what is left of the wait.
    expect(Math.max(...limits)).toBeLessThanOrEqual(10_000)
  })

  it('restores the backup when the server does not even start on the release', async () => {
    const { calls, deps } = host({ fails: `systemctl --user start ${SERVICE}` })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/could not start aifactory.service on v1.2.0/)
    expect(calls).toContain(`restore ${DUMP}`)
    expect(writersBetween(calls, 'backup', `restore ${DUMP}`)).toEqual([])
  })

  it('restores the backup when a migration failed half way', async () => {
    const { calls, deps } = host({ fails: 'pnpm db:migrate' })
    expect(await selfDeploy(plan, deps)).toMatchObject({ outcome: 'rolled_back' })
    expect(calls).toContain(`restore ${DUMP}`)
  })

  it('restores nothing when it failed before the migrations, and still goes back to the old build', async () => {
    const { calls, deps } = host({ fails: 'pnpm build' })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/the build of v1.2.0 failed/)
    expect(calls).not.toContain('backup')
    expect(calls.some((c) => c.startsWith('restore'))).toBe(false)
    expect(calls.slice(-2)).toEqual(REOPEN)
  })

  it('defers, changing nothing, when a task arrived after the decision and was still busy once the writers stopped', async () => {
    const { calls, deps } = host({ busy: [0, 1] })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'deferred', after: BEFORE })
    expect(result.reason).toMatch(
      /1 task\(s\) in a stage a restart would cut once the writers stopped/,
    )
    expect(calls).toEqual([...QUIESCE, `systemctl --user start ${SERVICE} (gate shut)`, ...REOPEN])
  })

  it('defers, changing nothing, when a newer release came while the workers drained', async () => {
    const { calls, deps } = host({
      superseded: [undefined, 'v1.3.0 is now the newest release, not v1.2.0'],
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'deferred', after: BEFORE })
    expect(result.reason).toMatch(/v1.3.0 is now the newest release/)
    expect(calls).not.toContain(`git checkout --detach ${TARGET}`)
    expect(calls.slice(-2)).toEqual(REOPEN)
  })

  it('defers without stopping anything when a task is busy or the release is superseded at the start', async () => {
    for (const options of [{ busy: [2] }, { superseded: ['v1.3.0 is now the newest release'] }]) {
      const { calls, deps } = host(options)
      expect(await selfDeploy(plan, deps)).toMatchObject({ outcome: 'deferred' })
      expect(calls).toEqual(QUIESCE.slice(0, 2))
    }
  })

  it('starts again the very workers and tunnel it stopped, though a pattern no longer finds them', async () => {
    const { calls, deps } = host({ busy: [0, 1] })
    await selfDeploy(plan, deps)
    expect(calls.filter((c) => c === LIST)).toHaveLength(1)
    expect(calls.at(-1)).toBe(`systemctl --user start ${OTHERS}`)
    expect(
      writerUnits(`${W1} loaded active running x\nnot-a-worker.service x\n${TUNNEL} x\n`),
    ).toEqual([W1, TUNNEL])
  })

  it('changes nothing when the tag no longer points at the commit its round tested', async () => {
    const { calls, deps } = host({ tagAt: 'c'.repeat(40) })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: BEFORE })
    expect(result.reason).toMatch(/nothing changed/)
    expect(calls).toEqual(QUIESCE.slice(0, 2))
  })

  it('fails with both reasons when the rollback fails too, and opens the gate for the person who must look', async () => {
    const { calls, deps } = host({ serves: () => ({ error: 'connection refused' }) })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: null })
    expect(result.reason).toMatch(/did not serve v1.2.0 in time: .*did not answer/)
    expect(result.reason).toMatch(/the rollback to a+ failed too/)
    expect(calls.at(-1)).toBe('gate open')
    expect(calls).not.toContain(`systemctl --user start ${OTHERS}`)
  })

  it('says so, and leaves production on the release, when the workers do not start after it was accepted', async () => {
    const { deps } = host({ fails: `systemctl --user start ${OTHERS}` })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: TARGET })
    expect(result.reason).toMatch(/production serves v1.2.0, but could not start the workers/)
  })
})

describe('whether the plan is still the newest passed release', () => {
  it('is, only for the same tag, the commit its round tested and a passed round', () => {
    expect(supersededBy(`v1.2.0|${TARGET}|passed\n`, plan)).toBeUndefined()
    expect(supersededBy(`v1.3.0|${'c'.repeat(40)}|\n`, plan)).toMatch(/v1.3.0 is now the newest/)
    expect(supersededBy(`v1.2.0|${'c'.repeat(40)}|passed`, plan)).toMatch(/now names c+/)
    expect(supersededBy(`v1.2.0|${TARGET}|found`, plan)).toMatch(/round of v1.2.0 is found/)
    expect(supersededBy('', plan)).toMatch(/no release could be read/)
  })

  it('reads only a repository name it can quote', () => {
    expect(newestReleaseQuery('getloopscale/loopfactory')).toContain(
      "t.repository = 'getloopscale/loopfactory'",
    )
    expect(() => newestReleaseQuery("o/r' or '1'='1")).toThrow(/is not a repository name/)
    expect(newestReleaseQuery('o/r')).toBe(releasesQuery('o/r', 1))
    expect(releasesQuery('o/r', 20)).toMatch(
      /group by d.tag\s+\) n .*order by n.first desc, n.tag\s+limit 20$/s,
    )
    expect(() => releasesQuery('o/r', 0)).toThrow(/is not a number of releases/)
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

describe('the database a deploy reaches, refused before anything is stopped', () => {
  const resolveWith = (envFile: string, published = '0.0.0.0:54329\n') =>
    resolveProduction(
      async (command) => (command === 'systemctl' ? '' : published),
      '/srv/factory',
      {},
      () => envFile,
    )

  it('refuses connection parameters that would move the connection away from what is checked', async () => {
    for (const query of ['?port=5433', '?host=/tmp', '?options=-c%20search_path%3Dother'])
      await expect(
        resolveWith(`DATABASE_URL=postgres://factory:x@localhost:54329/factory${query}\n`),
      ).rejects.toThrow(/carries connection parameters/)
  })

  it('refuses a URL with no port, whatever PGPORT says: the factory reads 5432 then, the migration client PGPORT', async () => {
    for (const extra of ['', 'PGPORT=54329\n', 'PGPORT=5432\n'])
      await expect(
        resolveWith(
          `DATABASE_URL=postgres://factory:x@localhost/factory\n${extra}`,
          '0.0.0.0:5432\n',
        ),
      ).rejects.toThrow(/names no port/)
  })

  it('refuses a maintenance database, which the restore connects to and so cannot drop', async () => {
    for (const db of ['postgres', 'template0', 'template1'])
      await expect(
        resolveWith(`DATABASE_URL=postgres://factory:x@localhost:54329/${db}\nBACKUP_DB=${db}\n`),
      ).rejects.toThrow(/not a database the restore can replace/)
  })

  it('refuses a database the restore could not replace as it was dumped', async () => {
    await expect(
      resolveWith('DATABASE_URL=postgres://factory:x@localhost:54329/Factory\nBACKUP_DB=Factory\n'),
    ).rejects.toThrow(/"Factory" is not a database the restore can replace/)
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
