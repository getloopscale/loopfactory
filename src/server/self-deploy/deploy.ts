import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'

import { readDatabaseUrl } from '../db/config'
import { HEALTH_READ_MS, type DeployCommand, type Served } from '../dogfood/staging'
import { configFromEnv, isDatabaseName, type BackupConfig } from '../ops/backup'

/**
 * The deploy of production to one release (#1188), run by the transient unit `apply.ts` starts, never by the server:
 * it stops and starts the server and the workers, so it cannot live in either.
 *
 * Nothing that writes runs between the backup and the moment the release is accepted, so a rollback that restores
 * the backup erases nothing anyone was told was kept:
 *
 *   1. the tag is fetched and must still point at the commit its round tested, no task may be in a stage a restart
 *      would cut, and the release must still be the newest one, with its round passed;
 *   2. the writers that run are named (the workers and the tunnel that brings the webhooks) and stopped: a worker
 *      stops taking jobs at once and lets the run it holds finish (its drain); then the server stops and the gate
 *      (`gate.ts`) is shut. The tasks and the newest release are read again, since the server ran on while the
 *      workers drained: a busy task or a newer release defers the deploy, changing nothing;
 *   3. the checkout moves to the commit, detached, and is installed and built;
 *   4. the backup is made, then the migrations run;
 *   5. the server starts behind the shut gate (no cron tick, no panel route, no tunnel, no worker) and must serve the
 *      commit on 127.0.0.1:3000 within `HEALTH_WAIT_MS`. Only then is the release accepted: the gate opens and the
 *      same tunnel and workers start again, by name.
 *
 * Any failure before the release was accepted, a server that does not start included, goes back to the commit served
 * before with the gate still shut: checkout, install, build, the backup restored when a migration ran, the server;
 * once it serves the old commit the gate opens and the others start. The result is written to a file, never to the
 * database it may restore, and the next pass of the `self-deploy` cron records it.
 */

/** How long production has to serve the tag's commit after it started. */
export const HEALTH_WAIT_MS = 180_000
export const HEALTH_POLL_MS = 3_000
export const SERVICE = 'aifactory.service'
export const WORKER_PATTERN = 'aifactory-worker@*.service'
/** The tunnel brings the webhooks in: stopped while the gate is shut. */
export const TUNNEL = 'aifactory-tunnel.service'
/** Where production answers its health probe: the server on this host, never through the tunnel. */
export const PRODUCTION_URL = 'http://127.0.0.1:3000'

export type DeployPlan = {
  attemptId: number
  /** The factory's own repository, whose newest release must still be this one. */
  repository: string
  tag: string
  /** The commit the tag pointed at when its round passed. */
  sha: string
  /** The commit production served when the deploy started. */
  before: string
  /** The production checkout. */
  root: string
  remote: string
  /** Where the result is written for the cron to record. */
  resultFile: string
}

export type DeployResult = {
  attemptId: number
  /** `deferred` changed nothing: a task was busy or a newer release came, and the tag may be tried again. */
  outcome: 'deployed' | 'rolled_back' | 'failed' | 'deferred'
  /** The commit production is left on, when known. */
  after: string | null
  reason: string
}

export type DeployDeps = {
  run: DeployCommand
  /** The production environment, from `resolveProduction`. */
  env: NodeJS.ProcessEnv
  /** What `/api/health` at `url` says it serves, read within `limitMs`. */
  served: (url: string, limitMs: number) => Promise<Served>
  /** How many tasks are in a stage of `BUSY_STAGES`, read from the database. */
  busyTasks: () => Promise<number>
  /** Why the plan is no longer the newest passed release, read from the database; nothing while it is. */
  superseded: () => Promise<string | undefined>
  /** Shuts and opens the gate (`gate.ts`). */
  gate: { shut: () => void; open: () => void }
  /** Makes the backup, returning the dump. */
  backup: () => Promise<string>
  /** Restores the database from that dump. */
  restore: (dump: string) => Promise<void>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Waits for `url` to serve `sha`; the reason it does not, or nothing once it does. The wait is `HEALTH_WAIT_MS` in
 * all: each read is given only what is left of it, and an answer that comes back after it counts for nothing, even
 * the right one.
 */
async function untilServed(
  deps: DeployDeps,
  url: string,
  sha: string,
): Promise<string | undefined> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline = now() + (deps.waitMs ?? HEALTH_WAIT_MS)
  let last = `${url}/api/health was not read`
  for (;;) {
    const left = deadline - now()
    if (left <= 0) return last
    const served = await deps.served(url, Math.min(left, HEALTH_READ_MS))
    if (now() > deadline) return `${url}/api/health answered only after the wait`
    if ('commit' in served && served.commit === sha) return undefined
    last =
      'error' in served
        ? `${url}/api/health did not answer: ${served.error}`
        : `${url}/api/health serves ${served.commit ?? 'no named commit'}, not ${sha}`
    await sleep(Math.max(0, Math.min(HEALTH_POLL_MS, deadline - now())))
  }
}

/**
 * The writers running now, by name (the workers and the tunnel): a pattern matches only loaded units, and a stopped
 * instance may be unloaded, so they are started again by the names read before they stopped.
 */
export const writerUnits = (listed: string) =>
  listed
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
    .filter((unit) => /^aifactory-worker@[A-Za-z0-9_.:-]+\.service$/.test(unit) || unit === TUNNEL)

/**
 * The newest releases of `repository`, newest first, each with the commit and the state of its round: `tag`, `sha`
 * (the round's, or the tag's first delivery's) and `state` (empty with no round). A release counts from its first
 * delivery, grouped over every delivery before the limit, ties broken by tag. The cron (`facts.ts`) and the unit
 * (`superseded`) both read this one query, so they cannot disagree on which release is the newest.
 */
export function releasesQuery(repository: string, limit: number) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error(`${JSON.stringify(repository)} is not a repository name`)
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`${limit} is not a number of releases`)
  return `select n.tag, coalesce(r.sha, n.sha) as sha, coalesce(r.state, '') as state from (
    select d.tag, (array_agg(d.sha order by d.at, d.id))[1] as sha, min(d.at) as first
    from delivery d join task t on t.id = d.task_id
    where t.repository = '${repository}' and d.kind = 'release'
    group by d.tag
  ) n left join dogfood_round r on r.repository = '${repository}' and r.tag = n.tag
  order by n.first desc, n.tag
  limit ${limit}`
}

/** The newest release alone, as the unit reads it. */
export const newestReleaseQuery = (repository: string) => releasesQuery(repository, 1)

/** Why the newest release psql printed (`tag|sha|state`) is not the plan's passed release; nothing when it is. */
export function supersededBy(printed: string, plan: Pick<DeployPlan, 'tag' | 'sha'>) {
  const [tag, sha, state] = printed.trim().split('|')
  if (!tag) return 'no release could be read'
  if (tag !== plan.tag) return `${tag} is now the newest release, not ${plan.tag}`
  if (sha !== plan.sha) return `${plan.tag} now names ${sha ?? 'no commit'}, not ${plan.sha}`
  if (state !== 'passed') return `the round of ${plan.tag} is ${state || 'gone'}, not passed`
  return undefined
}

export async function selfDeploy(plan: DeployPlan, deps: DeployDeps): Promise<DeployResult> {
  const step = async (args: [string, ...string[]], what: string) => {
    try {
      return await deps.run(args[0], args.slice(1), { cwd: plan.root, env: deps.env })
    } catch (error) {
      throw new Error(`${what}: ${message(error)}`)
    }
  }
  const result = (outcome: DeployResult['outcome'], after: string | null, reason: string) => ({
    attemptId: plan.attemptId,
    outcome,
    after,
    reason,
  })
  const systemctl = (verb: string, units: string[], what: string) =>
    units.length ? step(['systemctl', '--user', verb, ...units], what) : Promise.resolve('')
  /** Why the deploy must wait: a busy task or a newer release. */
  const waitReason = async () => {
    const busy = await deps.busyTasks()
    if (busy > 0) return `${busy} task(s) in a stage a restart would cut`
    return deps.superseded()
  }

  // 1. The tag, unchanged, and still the one to deploy.
  try {
    await step(
      ['git', 'fetch', '--force', plan.remote, `refs/tags/${plan.tag}:refs/tags/${plan.tag}`],
      `could not fetch ${plan.tag}`,
    )
    const tagged = (
      await step(['git', 'rev-parse', `refs/tags/${plan.tag}^{commit}`], 'could not read the tag')
    ).trim()
    if (tagged !== plan.sha)
      return result(
        'failed',
        plan.before,
        `${plan.tag} now points at ${tagged}, not ${plan.sha}, the commit its round tested; nothing changed`,
      )
    const wait = await waitReason()
    if (wait) return result('deferred', plan.before, `${wait}; nothing changed`)
  } catch (error) {
    return result('failed', plan.before, `${message(error)}; nothing changed`)
  }

  // The server on `sha`, then, once it serves it, the gate open and the other writers back.
  let others: string[] = []
  const serveAndOpen = async (sha: string) => {
    await systemctl('start', [SERVICE], `could not start ${SERVICE}`)
    const down = await untilServed(deps, PRODUCTION_URL, sha)
    if (down) throw new Error(`production did not serve ${sha}: ${down}`)
    deps.gate.open()
    await systemctl('start', others, 'could not start the workers and the tunnel')
  }

  // 2. No writer, and the gate shut.
  try {
    others = writerUnits(
      await step(
        [
          'systemctl',
          '--user',
          'list-units',
          '--plain',
          '--no-legend',
          '--state=active,activating,reloading',
          WORKER_PATTERN,
          TUNNEL,
        ],
        'could not list the workers and the tunnel',
      ),
    )
    await systemctl('stop', others, 'could not stop the workers and the tunnel')
    await systemctl('stop', [SERVICE], `could not stop ${SERVICE}`)
    deps.gate.shut()
    const wait = await waitReason()
    if (wait) {
      await serveAndOpen(plan.before)
      return result('deferred', plan.before, `${wait} once the writers stopped; nothing changed`)
    }
  } catch (error) {
    try {
      await serveAndOpen(plan.before)
    } catch (again) {
      deps.gate.open()
      return result(
        'failed',
        plan.before,
        `${message(error)}; starting production again failed too: ${message(again)}`,
      )
    }
    return result('failed', plan.before, `${message(error)}; nothing changed`)
  }

  // 3 to 5: behind the shut gate, until production serves the release.
  let dump: string | undefined
  let migrated = false
  let failure: string
  try {
    await step(['git', 'checkout', '--detach', plan.sha], `could not check out ${plan.tag}`)
    await step(['pnpm', 'install', '--frozen-lockfile'], `the install of ${plan.tag} failed`)
    await step(['pnpm', 'build'], `the build of ${plan.tag} failed`)
    try {
      dump = await deps.backup()
    } catch (error) {
      throw new Error(`the backup before the migrations failed: ${message(error)}`)
    }
    // Counted as run before it starts: a migration that failed half way may have changed the database.
    migrated = true
    await step(['pnpm', 'db:migrate'], `the migrations of ${plan.tag} failed`)
    await step(['pnpm', 'run', '--if-present', 'db:check'], `the database does not fit ${plan.tag}`)
    await systemctl('start', [SERVICE], `could not start ${SERVICE} on ${plan.tag}`)
    const down = await untilServed(deps, PRODUCTION_URL, plan.sha)
    if (!down) {
      // Accepted: from here what production writes is kept.
      deps.gate.open()
      try {
        await systemctl('start', others, 'could not start the workers and the tunnel')
      } catch (error) {
        return result(
          'failed',
          plan.sha,
          `production serves ${plan.tag}, but ${message(error)}; a person must start them`,
        )
      }
      return result('deployed', plan.sha, `production serves ${plan.tag}`)
    }
    failure = `production did not serve ${plan.tag} in time: ${down}`
  } catch (error) {
    failure = message(error)
  }

  // Back to what production served before, the gate still shut.
  try {
    await systemctl('stop', [SERVICE], `could not stop ${SERVICE}`)
    await step(['git', 'checkout', '--detach', plan.before], `could not check out ${plan.before}`)
    await step(
      ['pnpm', 'install', '--frozen-lockfile'],
      'the install of the previous commit failed',
    )
    await step(['pnpm', 'build'], 'the build of the previous commit failed')
    if (migrated) {
      if (!dump) throw new Error('a migration ran and no backup was made')
      try {
        await deps.restore(dump)
      } catch (error) {
        throw new Error(`the restore of ${dump} failed: ${message(error)}`)
      }
    }
    await serveAndOpen(plan.before)
  } catch (error) {
    // Nothing is left to protect, and a shut gate would keep the panel from the person who must look.
    deps.gate.open()
    return result(
      'failed',
      null,
      `${failure}; the rollback to ${plan.before} failed too: ${message(error)}`,
    )
  }
  const restored = migrated ? `, database restored from ${dump}` : ''
  return result('rolled_back', plan.before, `${failure}; rolled back to ${plan.before}${restored}`)
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The environment production runs with, and the backups of its database, checked before anything changes. The
 * transient unit inherits nothing of the service, so the service's own `Environment=` lines are read from systemd
 * and `.env.local` goes over them, as `EnvironmentFile=` does. The database the migrations reach (`DATABASE_URL`)
 * must be the one the backup dumps and a rollback restores: the same name (one the restore can replace) and user, on
 * this host, at the port the backup container publishes, with no connection parameter that could move it. Throws
 * with what does not match, before anything is stopped or changed.
 */
export async function resolveProduction(
  run: DeployCommand,
  root: string,
  base: NodeJS.ProcessEnv,
  readEnvFile: (path: string) => string | undefined = (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  },
): Promise<{ env: NodeJS.ProcessEnv; backups: BackupConfig }> {
  const options = { cwd: root, env: base }
  const shown = await run(
    'systemctl',
    ['--user', 'show', SERVICE, '-p', 'Environment', '--value'],
    options,
  )
  const service: NodeJS.ProcessEnv = {}
  for (const [, quoted, plain] of shown.trim().matchAll(/"([^"]*)"|(\S+)/g)) {
    const pair = quoted ?? plain ?? ''
    const at = pair.indexOf('=')
    if (at > 0) service[pair.slice(0, at)] = pair.slice(at + 1)
  }
  const file = readEnvFile(join(root, '.env.local'))
  const env: NodeJS.ProcessEnv = { ...base, ...service, ...(file ? parseEnv(file) : {}) }
  const url = new URL(readDatabaseUrl(env))
  // Parameters after `?` (port, host, options...) would move the connection away from what is checked here.
  if (url.search || url.hash)
    throw new Error(
      'DATABASE_URL carries connection parameters, so the database it reaches cannot be told',
    )
  const backups = configFromEnv(env)
  if (!isDatabaseName(backups.db))
    throw new Error(`${JSON.stringify(backups.db)} is not a database the restore can replace`)
  const database = decodeURIComponent(url.pathname.slice(1))
  const user = decodeURIComponent(url.username)
  if (database !== backups.db)
    throw new Error(`DATABASE_URL names the database ${database}, the backup dumps ${backups.db}`)
  if (user !== backups.user)
    throw new Error(`DATABASE_URL connects as ${user}, the backup as ${backups.user}`)
  if (!LOCAL.has(url.hostname))
    throw new Error(`DATABASE_URL is on ${url.hostname}, not the backup's container on this host`)
  const published = await run('docker', ['port', backups.container, '5432/tcp'], options)
  const ports = [...published.matchAll(/:(\d+)\s*$/gm)].map((m) => m[1])
  // Without a port the factory reads 5432 (`storageFromUrl`) while the migration client takes PGPORT first: the two
  // could reach different databases, so the port must be written.
  if (!url.port)
    throw new Error('DATABASE_URL names no port, so the database it reaches cannot be told')
  const port = url.port
  if (!ports.includes(port))
    throw new Error(
      `DATABASE_URL is at port ${port}, the container ${backups.container} publishes ${ports.join(', ') || 'none'}`,
    )
  return { env, backups }
}

/** Writes the result where the cron reads it, all at once: a half-written file is never read as one. */
export function writeResult(file: string, result: DeployResult) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(`${file}.tmp`, JSON.stringify(result) + '\n', { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

/** The result the deploy of `attemptId` wrote, or nothing while it has not. */
export function readResult(
  file: string,
  attemptId: number,
  read: (file: string) => string = (f) => readFileSync(f, 'utf8'),
): DeployResult | undefined {
  let text: string
  try {
    text = read(file)
  } catch {
    return undefined
  }
  const unreadable = {
    attemptId,
    outcome: 'failed',
    after: null,
    reason: `the deploy left a result that cannot be read (${file})`,
  } as const
  try {
    const parsed = JSON.parse(text) as Partial<DeployResult>
    const known = ['deployed', 'rolled_back', 'failed', 'deferred'] as const
    const outcome = known.find((o) => o === parsed.outcome)
    if (parsed.attemptId !== attemptId || !outcome || typeof parsed.reason !== 'string')
      return unreadable
    return {
      attemptId,
      outcome,
      after: typeof parsed.after === 'string' ? parsed.after : null,
      reason: parsed.reason,
    }
  } catch {
    return unreadable
  }
}
