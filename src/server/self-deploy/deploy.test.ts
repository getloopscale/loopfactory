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
  WORKER_STOP_MS,
  writerUnits,
  writeResult,
  type DeployDeps,
  type DeployPlan,
} from './deploy'

const BEFORE = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const DUMP = '/backups/factory-20261222-100000.dump'
const RESTORE = `restore ${DUMP} ${'f'.repeat(64)}`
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
  /** Another command that fails every time it runs. */
  alwaysFails?: string
  tagAt?: string
  /** The busy counts read one after the other; 0 once they run out. */
  busy?: number[]
  /** What `superseded` answers, one read after the other; nothing once they run out. */
  superseded?: (string | undefined)[]
  /** What `/api/health` answers; by default what was last checked out. `restarted` once the deploy started it. */
  serves?: (checkedOut: string, restarted: boolean) => Served
  /** What `git rev-parse HEAD` answers, by how many times it was read; the checkout by default. */
  headAt?: (read: number, checkedOut: string) => string
  /** The workers still draining after their stop returned (or failed). */
  draining?: string[]
  /** The time limit each command was given, by its words. */
  timeouts?: Map<string, number | undefined>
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
  let restarted = false
  let heads = 0
  const busy = [...(options.busy ?? [])]
  const superseded = [...(options.superseded ?? [])]
  const deps: DeployDeps = {
    env: {},
    run: async (command, args, { timeoutMs }) => {
      const line = [command, ...args].join(' ')
      options.timeouts?.set(line, timeoutMs)
      if (line === `systemctl --user start ${SERVICE}`) restarted = true
      calls.push(
        line === `systemctl --user start ${SERVICE}` && shut ? `${line} (gate shut)` : line,
      )
      if (options.alwaysFails && line.startsWith(options.alwaysFails))
        throw new Error(`${command} failed`)
      if (options.fails && line.startsWith(options.fails) && !failed) {
        failed = true
        throw new Error(`${command} failed`)
      }
      if (line === 'git rev-parse HEAD')
        return `${options.headAt?.(heads++, checkedOut) ?? checkedOut}\n`
      if (line.startsWith('git rev-parse')) return `${options.tagAt ?? TARGET}\n`
      if (line.startsWith('systemctl --user show -p ActiveState'))
        return (
          args
            .slice(5)
            .map((u) => (options.draining?.includes(u) ? 'deactivating' : 'inactive'))
            // As systemd prints several units: a blank line between two.
            .join('\n\n') + '\n'
        )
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
      return options.serves ? options.serves(checkedOut, restarted) : { commit: checkedOut }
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
      return { path: DUMP, sha256: 'f'.repeat(64) }
    },
    restore: async (dump) => {
      calls.push(`restore ${dump.path} ${dump.sha256}`)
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
  'git rev-parse HEAD',
  LIST,
  `systemctl --user stop ${OTHERS}`,
  `systemctl --user show -p ActiveState --value ${OTHERS}`,
  `systemctl --user stop ${SERVICE}`,
  'gate shut',
  'git rev-parse HEAD',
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
      RESTORE,
      `systemctl --user start ${SERVICE} (gate shut)`,
      ...REOPEN,
    ])
    expect(writersBetween(calls, 'backup', RESTORE)).toEqual([])
    expect(calls.indexOf('gate open')).toBeGreaterThan(calls.indexOf(RESTORE))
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
    expect(calls).toContain(RESTORE)
    expect(writersBetween(calls, 'backup', RESTORE)).toEqual([])
    // Each read is given no more than what is left of the wait.
    expect(Math.max(...limits)).toBeLessThanOrEqual(10_000)
  })

  it('restores the backup when the server does not even start on the release', async () => {
    const { calls, deps } = host({ fails: `systemctl --user start ${SERVICE}` })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'rolled_back', after: BEFORE })
    expect(result.reason).toMatch(/could not start aifactory.service on v1.2.0/)
    expect(calls).toContain(RESTORE)
    expect(writersBetween(calls, 'backup', RESTORE)).toEqual([])
  })

  it('restores the backup when a migration failed half way', async () => {
    const { calls, deps } = host({ fails: 'pnpm db:migrate' })
    expect(await selfDeploy(plan, deps)).toMatchObject({ outcome: 'rolled_back' })
    expect(calls).toContain(RESTORE)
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
      expect(calls).toEqual(QUIESCE.slice(0, 3))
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
    const { calls, deps } = host({
      serves: (checkedOut, restarted) =>
        restarted ? { error: 'connection refused' } : { commit: checkedOut },
    })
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

/** A resolver of this host: `localhost` is both loopback addresses, a literal address is itself. */
const hosts = async (host: string) => (host === 'localhost' ? ['127.0.0.1', '::1'] : [host])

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
        hosts,
      ),
    }
  }

  it("takes the service's own DATABASE_URL when .env.local sets none, as the unit does", async () => {
    const { calls, done } = resolve('FACTORY_SELF_DEPLOY_MODE=auto\n')
    const { env, backups } = await done
    // The URL the service uses, unchanged: the migrations reach what it reaches.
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
      /at localhost:54329, which reaches 127.0.0.1, ::1, where the container aifactory-postgres-1 is not bound \(it publishes 0.0.0.0:5432\)/,
    )
  })
})

describe('the address the migrations reach, the one the container is bound to (#1188)', () => {
  const SHOWN = 'DATABASE_URL=postgres://factory:x@127.0.0.1:54329/factory'
  const resolveAt = (url: string, published: string, extra = '') =>
    resolveProduction(
      async (command) => (command === 'systemctl' ? '' : published),
      '/srv/factory',
      { PGHOST: 'elsewhere', PGHOSTADDR: '10.0.0.9' },
      () => `DATABASE_URL=${url}\n${extra}`,
      hosts,
    )

  it('refuses the same port bound on another address, which may be another Postgres', async () => {
    await expect(
      resolveAt('postgres://factory:x@127.0.0.1:54329/factory', '127.0.0.2:54329\n'),
    ).rejects.toThrow(/is at 127.0.0.1:54329, which reaches 127.0.0.1, .*publishes 127.0.0.2:54329/)
    await expect(
      resolveAt('postgres://factory:x@[::1]:54329/factory', '127.0.0.1:54329\n'),
    ).rejects.toThrow(/publishes 127.0.0.1:54329/)
  })

  it("accepts the address itself or its family's wildcard, and leaves the URL as the service uses it", async () => {
    for (const published of ['127.0.0.1:54329\n', '0.0.0.0:54329\n'])
      expect((await resolveAt(SHOWN.slice(13), published)).env.DATABASE_URL).toBe(SHOWN.slice(13))
    expect(
      (await resolveAt('postgres://factory:x@[::1]:54329/factory', '[::]:54329\n')).env
        .DATABASE_URL,
    ).toBe('postgres://factory:x@[::1]:54329/factory')
  })

  it('refuses localhost unless the container is bound at every address it resolves to, as the service reaches it', async () => {
    const local = 'postgres://factory:x@localhost:54329/factory'
    // The service's localhost is 127.0.0.1 or ::1: a container on 127.0.0.2 alone is another endpoint.
    await expect(resolveAt(local, '127.0.0.2:54329\n')).rejects.toThrow(
      /at localhost:54329, which reaches 127.0.0.1, ::1, where the container/,
    )
    // Bound on 127.0.0.1 only, ::1 could be another Postgres.
    await expect(resolveAt(local, '127.0.0.1:54329\n')).rejects.toThrow(/which reaches ::1,/)
    for (const published of ['127.0.0.1:54329\n[::1]:54329\n', '0.0.0.0:54329\n[::]:54329\n'])
      expect((await resolveAt(local, published)).env.DATABASE_URL).toBe(local)
  })

  it('refuses a host that resolves to nothing', async () => {
    await expect(
      resolveProduction(
        async (command) => (command === 'systemctl' ? '' : '0.0.0.0:54329\n'),
        '/srv/factory',
        {},
        () => 'DATABASE_URL=postgres://factory:x@localhost:54329/factory\n',
        async () => [],
      ),
    ).rejects.toThrow(/which reaches localhost, where the container/)
  })

  it('leaves no PG* variable that could move the migration client', async () => {
    const { env } = await resolveAt(SHOWN.slice(13), '127.0.0.1:54329\n', 'PGPORT=5432\n')
    expect(env.PGHOST ?? env.PGHOSTADDR ?? env.PGPORT).toBeUndefined()
  })
})

describe('the database a deploy reaches, refused before anything is stopped', () => {
  const resolveWith = (envFile: string, published = '0.0.0.0:54329\n') =>
    resolveProduction(
      async (command) => (command === 'systemctl' ? '' : published),
      '/srv/factory',
      {},
      () => envFile,
      hosts,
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

describe('a plan that went stale, and the drain of the workers (#1188)', () => {
  it("defers, running nothing, and names the commit production serves when it no longer serves the plan's", async () => {
    // A deploy by hand moved production to a newer commit between the cron's plan and the unit.
    const NEWER = 'd'.repeat(40)
    const { calls, deps } = host({ serves: () => ({ commit: NEWER }) })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'deferred', after: NEWER })
    expect(result.reason).toMatch(/production serves d+, not a+, the commit the plan was made over/)
    expect(calls).toEqual([])
  })

  it('defers, running nothing, and claims no commit when production does not say which it serves', async () => {
    for (const served of [{ error: 'connection refused' }, { commit: null }]) {
      const { calls, deps } = host({ serves: () => served })
      const result = await selfDeploy(plan, deps)
      expect(result).toMatchObject({ outcome: 'deferred', after: null })
      expect(calls).toEqual([])
    }
  })

  it("defers, stopping nothing, when the checkout moved while production still serves the plan's commit", async () => {
    const NEWER = 'd'.repeat(40)
    const { calls, deps } = host({ headAt: () => NEWER })
    const result = await selfDeploy(plan, deps)
    // Production was probed on BEFORE: that is what it is left on, whatever the checkout says.
    expect(result).toMatchObject({ outcome: 'deferred', after: BEFORE })
    expect(result.reason).toMatch(/the checkout moved to d+ .*which production still serves/)
    expect(calls).toEqual(QUIESCE.slice(0, 3))
  })

  it('names the commit the rollback confirmed though the workers did not start after it', async () => {
    const { calls, deps } = host({
      serves: (checkedOut) => ({ commit: checkedOut === TARGET ? null : checkedOut }),
      fails: `systemctl --user start ${OTHERS}`,
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: BEFORE })
    expect(result.reason).toMatch(/the rollback to a+ failed too: could not start the workers/)
    expect(calls).toContain(RESTORE)
  })

  it('names the commit production was confirmed on again though the workers did not start after a failed stop', async () => {
    const { deps } = host({
      fails: `systemctl --user stop ${SERVICE}`,
      alwaysFails: `systemctl --user start ${OTHERS}`,
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: BEFORE })
    expect(result.reason).toMatch(
      /starting production again failed too: could not start the workers/,
    )
  })

  it('claims no commit when the server stopped and did not come back', async () => {
    const { deps } = host({
      fails: `systemctl --user stop ${SERVICE}`,
      serves: (checkedOut, restarted) =>
        restarted ? { error: 'connection refused' } : { commit: checkedOut },
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: null })
    expect(result.reason).toMatch(/starting production again failed too/)
  })

  it('reads one state per unit across the blank lines systemd prints between them, and deploys', async () => {
    const { calls, deps } = host()
    expect(await selfDeploy(plan, deps)).toMatchObject({ outcome: 'deployed' })
    expect(calls).toContain(`systemctl --user show -p ActiveState --value ${OTHERS}`)
  })

  it('never checks out or rolls back over a checkout that moved while the writers stopped, and serves it again', async () => {
    const NEWER = 'd'.repeat(40)
    const { calls, deps } = host({
      headAt: (read) => (read === 0 ? BEFORE : NEWER),
      serves: (checkedOut, restarted) => ({ commit: restarted ? NEWER : checkedOut }),
    })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'deferred', after: NEWER })
    expect(calls.some((c) => c.startsWith('git checkout'))).toBe(false)
    expect(calls.slice(-3)).toEqual([`systemctl --user start ${SERVICE} (gate shut)`, ...REOPEN])
  })

  it('gives the stop of the workers their whole drain, longer than the staging limit of 30 minutes', async () => {
    const timeouts = new Map<string, number | undefined>()
    const { deps } = host({ timeouts })
    expect(await selfDeploy(plan, deps)).toMatchObject({ outcome: 'deployed' })
    const stop = timeouts.get(`systemctl --user stop ${OTHERS}`)
    expect(stop).toBe(WORKER_STOP_MS)
    expect(WORKER_STOP_MS).toBeGreaterThan(243 * 60_000)
    expect(timeouts.get('pnpm build')).toBeUndefined()
  })

  it('starts nothing again and moves nothing while a worker still drains after its stop failed', async () => {
    const { calls, deps } = host({ fails: `systemctl --user stop ${OTHERS}`, draining: [W2] })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: BEFORE })
    expect(result.reason).toMatch(/aifactory-worker@2.service is deactivating/)
    expect(calls.at(-1)).toBe(`systemctl --user show -p ActiveState --value ${OTHERS}`)
    expect(calls.some((c) => c.startsWith('systemctl --user start'))).toBe(false)
  })

  it('starts the writers again when their stop failed but every one stopped', async () => {
    const { calls, deps } = host({ fails: `systemctl --user stop ${OTHERS}` })
    const result = await selfDeploy(plan, deps)
    expect(result).toMatchObject({ outcome: 'failed', after: BEFORE })
    expect(result.reason).toMatch(/nothing changed/)
    expect(calls.slice(-2)).toEqual(REOPEN)
  })
})
