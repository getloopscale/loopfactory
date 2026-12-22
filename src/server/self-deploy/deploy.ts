import { lookup } from 'node:dns/promises'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'

import { readDatabaseUrl } from '../db/config'
import { HEALTH_READ_MS, type Served } from '../dogfood/staging'
import { configFromEnv, isDatabaseName, type BackupConfig } from '../ops/backup'

/**
 * The deploy of production to one release (#1188), run by the transient unit `apply.ts` starts, never by the server:
 * it stops and starts the server and the workers, so it cannot live in either.
 *
 * Nothing that writes runs between the backup and the moment the release is accepted, so a rollback that restores
 * the backup erases nothing anyone was told was kept:
 *
 *   1. the tag is fetched and must still point at the commit its round tested, production must still serve, and its
 *      checkout still be on, the commit the plan was made over, no task may be in a stage a restart would cut, and
 *      the release must still be the newest one, with its round passed;
 *   2. the writers that run are named (the workers and the tunnel that brings the webhooks) and stopped: a worker
 *      stops taking jobs at once and lets the run it holds finish (its drain); then the server stops and the gate
 *      (`gate.ts`) is shut. A worker still draining once its stop returned stops the deploy there, with nothing
 *      started again. The checkout is read again (the rollback goes back to that commit), and the tasks and the newest release are read again, since the server ran on while the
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
/**
 * How long the stop of the workers may take: a worker drains the run it holds for up to its `TimeoutStopSec`
 * (243 minutes, `ops/systemd/aifactory-worker@.service`), after which systemd kills it, so the stop always ends
 * within this. Every other command has the staging limit.
 */
export const WORKER_STOP_MS = 250 * 60_000

/** Runs one command of the deploy; rejects with what it printed last when it fails or passes `timeoutMs`. */
export type ProductionCommand = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<string>

/** The dump a deploy made, by its path and its SHA-256: a rollback restores that very file or nothing. */
export type Dump = { path: string; sha256: string }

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
  run: ProductionCommand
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
  backup: () => Promise<Dump>
  /** Restores the database from that dump, refusing any other file before anything is dropped. */
  restore: (dump: Dump) => Promise<void>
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
 * (the tag's first delivery's), `state` (empty with no round, or a round of another commit) and `round_sha`. A release counts from its first
 * delivery, grouped over every delivery before the limit, ties broken by tag. The cron (`facts.ts`) and the unit
 * (`superseded`) both read this one query, so they cannot disagree on which release is the newest.
 */
export function releasesQuery(repository: string, limit: number) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error(`${JSON.stringify(repository)} is not a repository name`)
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`${limit} is not a number of releases`)
  // A round counts only for the commit the release delivered: a round of the same tag on another commit tested
  // something else, so its state is not the release's (`round_sha` names what it tested).
  return `select n.tag, n.sha, case when r.sha = n.sha then r.state else '' end as state,
    coalesce(r.sha, '') as round_sha from (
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
  const step = async (args: [string, ...string[]], what: string, timeoutMs?: number) => {
    try {
      return await deps.run(args[0], args.slice(1), {
        cwd: plan.root,
        env: deps.env,
        ...(timeoutMs ? { timeoutMs } : {}),
      })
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
  const systemctl = (verb: string, units: string[], what: string, timeoutMs?: number) =>
    units.length
      ? step(['systemctl', '--user', verb, ...units], what, timeoutMs)
      : Promise.resolve('')
  /** The commit the production checkout is on. */
  const head = async () =>
    (await step(['git', 'rev-parse', 'HEAD'], 'could not read the checkout')).trim()
  /** The units of `units` that have not stopped, with their state; empty once all have. */
  const running = async (units: string[]) => {
    if (!units.length) return []
    // systemd prints a blank line between the units it shows: one nonempty state per unit asked.
    const states = (
      await step(
        ['systemctl', '--user', 'show', '-p', 'ActiveState', '--value', ...units],
        'could not read whether the writers stopped',
      )
    )
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (states.length !== units.length)
      throw new Error(`systemd answered ${states.length} state(s) for ${units.length} unit(s)`)
    return units
      .map((unit, i) => [unit, states[i].trim()] as const)
      .filter(([, state]) => state !== 'inactive' && state !== 'failed')
      .map(([unit, state]) => `${unit} is ${state}`)
  }
  /** Why the deploy must wait: a busy task or a newer release. */
  const waitReason = async () => {
    const busy = await deps.busyTasks()
    if (busy > 0) return `${busy} task(s) in a stage a restart would cut`
    return deps.superseded()
  }

  // 1. Production still on the commit the plan was made over, the tag unchanged, and still the one to deploy. The
  // plan is only good while production serves that commit: a deploy by hand since then would be downgraded, and a
  // rollback would go back to a commit production no longer served. Read first, so every result below names a
  // commit the probe confirmed.
  const served = await deps.served(PRODUCTION_URL, HEALTH_READ_MS)
  if (!('commit' in served) || served.commit !== plan.before)
    return result(
      'deferred',
      'commit' in served ? served.commit : null,
      `production serves ${'commit' in served ? (served.commit ?? 'no named commit') : `nothing it could say (${served.error})`}, not ${plan.before}, the commit the plan was made over; nothing changed`,
    )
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
    // The checkout must be there too: a rollback rebuilds it. Production itself still serves the plan's commit.
    const checkedOut = await head()
    if (checkedOut !== plan.before)
      return result(
        'deferred',
        plan.before,
        `the checkout moved to ${checkedOut} since the plan, made over ${plan.before}, which production still serves; nothing changed`,
      )
    const wait = await waitReason()
    if (wait) return result('deferred', plan.before, `${wait}; nothing changed`)
  } catch (error) {
    return result('failed', plan.before, `${message(error)}; nothing changed`)
  }

  /**
   * The commit the probe last confirmed production serves, while the server has not been stopped since: what a
   * result names as the commit production is left on. Null while nobody knows (the server stopped, or not back).
   */
  let confirmed: string | null = plan.before
  const stopServer = async () => {
    confirmed = null
    await systemctl('stop', [SERVICE], `could not stop ${SERVICE}`)
  }
  // The server on `sha`, then, once it serves it, the gate open and the other writers back.
  let others: string[] = []
  const serveAndOpen = async (sha: string) => {
    await systemctl('start', [SERVICE], `could not start ${SERVICE}`)
    const down = await untilServed(deps, PRODUCTION_URL, sha)
    if (down) throw new Error(`production did not serve ${sha}: ${down}`)
    // Confirmed, whatever becomes of the workers and the tunnel.
    confirmed = sha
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
    let stopError: unknown
    try {
      await systemctl('stop', others, 'could not stop the workers and the tunnel', WORKER_STOP_MS)
    } catch (error) {
      stopError = error
    }
    // Whatever the stop answered, nothing starts again, and nothing moves, while a worker is still draining.
    const left = await running(others)
    if (left.length) {
      const why = stopError ? `${message(stopError)}; ` : ''
      return result(
        'failed',
        confirmed,
        `${why}${left.join(', ')}: the deploy did not wait for the stop to end, and changed nothing else; a person must look`,
      )
    }
    if (stopError) throw stopError
    await stopServer()
    deps.gate.shut()
    // Read again with every writer stopped: the rollback goes back to this very commit.
    const checkedOut = await head()
    if (checkedOut !== plan.before) {
      await serveAndOpen(checkedOut)
      return result(
        'deferred',
        checkedOut,
        `the checkout moved to ${checkedOut} since the plan, made over ${plan.before}; nothing changed`,
      )
    }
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
        confirmed,
        `${message(error)}; starting production again failed too: ${message(again)}`,
      )
    }
    return result('failed', plan.before, `${message(error)}; nothing changed`)
  }

  // 3 to 5: behind the shut gate, until production serves the release.
  let dump: Dump | undefined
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
      confirmed = plan.sha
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
    await stopServer()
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
        throw new Error(`the restore of ${dump.path} failed: ${message(error)}`)
      }
    }
    await serveAndOpen(plan.before)
  } catch (error) {
    // Nothing is left to protect, and a shut gate would keep the panel from the person who must look.
    deps.gate.open()
    return result(
      'failed',
      confirmed,
      `${failure}; the rollback to ${plan.before} failed too: ${message(error)}`,
    )
  }
  const restored = migrated && dump ? `, database restored from ${dump.path}` : ''
  return result('rolled_back', plan.before, `${failure}; rolled back to ${plan.before}${restored}`)
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The addresses of `reached` (what the URL's host resolves to) that the container is not bound to at `port`, by
 * `docker port`: an address counts as bound when it is published itself or by its family's wildcard (127.0.0.2 is
 * not 127.0.0.1, even at the same port). Every address must be bound, since the client may connect to any of them.
 */
export function unboundAddresses(reached: string[], port: string, published: string) {
  const bound = [...published.matchAll(/^\s*(\S+):(\d+)\s*$/gm)]
    .filter((m) => m[2] === port)
    .map((m) => m[1].replace(/^\[(.*)\]$/, '$1'))
  const covers = (host: string, address: string) =>
    host === address ||
    (host === '0.0.0.0' && address.includes('.')) ||
    (host === '::' && address.includes(':'))
  return reached.filter((address) => !bound.some((host) => covers(host, address)))
}

/** Every address `host` resolves to on this host, as the service's Postgres client may try them. */
export const lookupAll = async (host: string) =>
  (await lookup(host, { all: true })).map((a) => a.address)

/**
 * The environment production runs with, and the backups of its database, checked before anything changes. The
 * transient unit inherits nothing of the service, so the service's own `Environment=` lines are read from systemd
 * and `.env.local` goes over them, as `EnvironmentFile=` does. The database the migrations reach (`DATABASE_URL`)
 * must be the one the backup dumps and a rollback restores: the same name (one the restore can replace) and user, on
 * this host, at the port the backup container publishes, with no connection parameter that could move it. Throws
 * with what does not match, before anything is stopped or changed.
 */
export async function resolveProduction(
  run: ProductionCommand,
  root: string,
  base: NodeJS.ProcessEnv,
  readEnvFile: (path: string) => string | undefined = (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  },
  resolveHost: (host: string) => Promise<string[]> = lookupAll,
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
  // Without a port the factory reads 5432 (`storageFromUrl`) while the migration client takes PGPORT first: the two
  // could reach different databases, so the port must be written.
  if (!url.port)
    throw new Error('DATABASE_URL names no port, so the database it reaches cannot be told')
  const published = await run('docker', ['port', backups.container, '5432/tcp'], options)
  // The service, the migrations and the deploy's reads all use this one URL, unchanged: whatever address its host
  // resolves to (`localhost` may be 127.0.0.1 and ::1), the container must be bound there, or another Postgres
  // could answer one of them.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
  const reached = await resolveHost(host)
  const unbound = reached.length ? unboundAddresses(reached, url.port, published) : [host]
  if (unbound.length)
    throw new Error(
      `DATABASE_URL is at ${url.hostname}:${url.port}, which reaches ${unbound.join(', ')}, where the container ${backups.container} is not bound (it publishes ${published.trim().split('\n').join(', ') || 'nothing'})`,
    )
  // No PG* variable may move the migration client away from that URL.
  for (const name of ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGSERVICE'])
    delete env[name]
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
