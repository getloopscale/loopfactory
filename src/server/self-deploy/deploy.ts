import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'

import { readDatabaseUrl } from '../db/config'
import type { DeployCommand, Served } from '../dogfood/staging'
import { configFromEnv, type BackupConfig } from '../ops/backup'

/**
 * The deploy of production to one release (#1188), run by the transient unit `apply.ts` starts, never by the server:
 * it stops and starts the server and the workers, so it cannot live in either.
 *
 * Nothing that writes runs between the backup and the moment the release is accepted, so a rollback that restores
 * the backup erases nothing anyone was told was kept:
 *
 *   1. the tag is fetched and must still point at the commit its round tested;
 *   2. the workers that run are named, then stopped: a worker stops taking jobs at once and lets the run it holds
 *      finish (its drain), so no task enters a stage while the deploy holds them, and none is cut; then the server,
 *      which serves the webhook and runs the crons, is stopped. With a task still in a stage a restart would cut,
 *      both come back and the deploy is `deferred`, changing nothing;
 *   3. the checkout moves to the commit, detached, and is installed and built;
 *   4. the backup is made, then the migrations run;
 *   5. the new build is started as a probe on a port of its own, with no job and no cron, and must serve the commit
 *      within `HEALTH_WAIT_MS`. Only then is the release accepted;
 *   6. the server starts and must serve the commit on 127.0.0.1:3000 within `HEALTH_WAIT_MS`; then the same workers
 *      start again, by name.
 *
 * A failure before the release was accepted goes back to the commit served before: checkout, install, build, the
 * backup restored only when a migration ran, the server and then the workers. A server that does not come up after
 * the release was accepted (6) has run, so writes may have been acknowledged: the code goes back the same way and
 * the database is kept, and the result says so. The result is written to a file, never to the database it may
 * restore, and the next pass of the `self-deploy` cron records it.
 */

/** How long the probe, and then production, have to serve the tag's commit. */
export const HEALTH_WAIT_MS = 180_000
export const HEALTH_POLL_MS = 3_000
export const SERVICE = 'aifactory.service'
export const WORKER_PATTERN = 'aifactory-worker@*.service'
/** Where production answers its health probe: the server on this host, never through the tunnel. */
export const PRODUCTION_URL = 'http://127.0.0.1:3000'
/** The port of the probe: nothing else listens there, so nobody but the deploy reaches it. */
export const PROBE_PORT = 3099

export type DeployPlan = {
  attemptId: number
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
  /** `deferred` changed nothing: a task was in a stage a restart would cut, and the tag may be tried again. */
  outcome: 'deployed' | 'rolled_back' | 'failed' | 'deferred'
  /** The commit production is left on, when known. */
  after: string | null
  reason: string
}

/** A running probe of the new build. */
export type Probe = { url: string; stop: () => Promise<void> }

export type DeployDeps = {
  run: DeployCommand
  /** The production environment, from `resolveProduction`. */
  env: NodeJS.ProcessEnv
  /** What `/api/health` at `url` says it serves. */
  served: (url: string) => Promise<Served>
  /** How many tasks are in a stage of `BUSY_STAGES`, read from the database. */
  busyTasks: () => Promise<number>
  /** Makes the backup, returning the dump. */
  backup: () => Promise<string>
  /** Restores the database from that dump. */
  restore: (dump: string) => Promise<void>
  /** Starts the checked-out build with no job and no cron, on a port of its own. */
  probe: () => Promise<Probe>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Waits for `url` to serve `sha`; the reason it does not, or nothing once it does. */
async function untilServed(
  deps: DeployDeps,
  url: string,
  sha: string,
): Promise<string | undefined> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline = now() + (deps.waitMs ?? HEALTH_WAIT_MS)
  for (;;) {
    const served = await deps.served(url)
    if ('commit' in served && served.commit === sha) return undefined
    if (now() >= deadline)
      return 'error' in served
        ? `${url}/api/health did not answer: ${served.error}`
        : `${url}/api/health serves ${served.commit ?? 'no named commit'}, not ${sha}`
    await sleep(HEALTH_POLL_MS)
  }
}

/** The worker units running now, by name: a pattern matches only loaded units, and a stopped one may be unloaded. */
export const workerUnits = (listed: string) =>
  listed
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
    .filter((unit) => /^aifactory-worker@[A-Za-z0-9_.:-]+\.service$/.test(unit))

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

  // 1. The tag, unchanged.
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
    if ((await deps.busyTasks()) > 0)
      return result(
        'deferred',
        plan.before,
        'a task is in a stage a restart would cut; nothing changed',
      )
  } catch (error) {
    return result('failed', plan.before, `${message(error)}; nothing changed`)
  }

  // Starts what was stopped: the server, once it serves `sha`, and then the same workers.
  let workers: string[] = []
  const startAll = async (sha: string) => {
    await systemctl('start', [SERVICE], `could not start ${SERVICE}`)
    const down = await untilServed(deps, PRODUCTION_URL, sha)
    if (down) throw new Error(`production did not serve ${sha}: ${down}`)
    await systemctl('start', workers, 'could not start the workers')
  }

  // 2. No writer: the workers drain and take nothing more, then the server stops.
  try {
    workers = workerUnits(
      await step(
        [
          'systemctl',
          '--user',
          'list-units',
          '--plain',
          '--no-legend',
          '--state=active,activating,reloading',
          WORKER_PATTERN,
        ],
        'could not list the workers',
      ),
    )
    await systemctl('stop', workers, 'could not stop the workers')
    await systemctl('stop', [SERVICE], `could not stop ${SERVICE}`)
    const busy = await deps.busyTasks()
    if (busy > 0) {
      await startAll(plan.before)
      return result(
        'deferred',
        plan.before,
        `${busy} task(s) still in a stage a restart would cut once the workers stopped; nothing changed`,
      )
    }
  } catch (error) {
    try {
      await startAll(plan.before)
    } catch (again) {
      return result(
        'failed',
        plan.before,
        `${message(error)}; restarting failed too: ${message(again)}`,
      )
    }
    return result('failed', plan.before, `${message(error)}; nothing changed`)
  }

  // 3 to 5: until the probe serves the commit, nothing writes, and a rollback may restore the backup.
  let dump: string | undefined
  let migrated = false
  let failure: string | undefined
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
    const probe = await deps.probe()
    const unhealthy = await untilServed(deps, probe.url, plan.sha).finally(() => probe.stop())
    if (unhealthy) failure = `the new build did not serve ${plan.tag} in time: ${unhealthy}`
  } catch (error) {
    failure = message(error)
  }

  // 6. Accepted: the server and the workers start on the release.
  let accepted = false
  if (!failure) {
    accepted = true
    try {
      await startAll(plan.sha)
      return result('deployed', plan.sha, `production serves ${plan.tag}`)
    } catch (error) {
      failure = message(error)
    }
  }

  // Back to what production served before.
  const restore = migrated && !accepted
  try {
    if (accepted) await systemctl('stop', [SERVICE, ...workers], 'could not stop the services')
    await step(['git', 'checkout', '--detach', plan.before], `could not check out ${plan.before}`)
    await step(
      ['pnpm', 'install', '--frozen-lockfile'],
      'the install of the previous commit failed',
    )
    await step(['pnpm', 'build'], 'the build of the previous commit failed')
    if (restore) {
      if (!dump) throw new Error('a migration ran and no backup was made')
      try {
        await deps.restore(dump)
      } catch (error) {
        throw new Error(`the restore of ${dump} failed: ${message(error)}`)
      }
    }
    await startAll(plan.before)
  } catch (error) {
    return result(
      'failed',
      null,
      `${failure}; the rollback to ${plan.before} failed too: ${message(error)}`,
    )
  }
  const database = restore
    ? `, database restored from ${dump}`
    : accepted && migrated
      ? ', database kept as migrated: production had run on it'
      : ''
  return result('rolled_back', plan.before, `${failure}; rolled back to ${plan.before}${database}`)
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The environment production runs with, and the backups of its database, checked before anything changes. The
 * transient unit inherits nothing of the service, so the service's own `Environment=` lines are read from systemd
 * and `.env.local` goes over them, as `EnvironmentFile=` does. The database the migrations reach (`DATABASE_URL`)
 * must be the one the backup dumps and a rollback restores: the same name and user, on this host, at the port the
 * backup container publishes. Throws with what does not match.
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
  const backups = configFromEnv(env)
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
  const port = url.port || '5432'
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
