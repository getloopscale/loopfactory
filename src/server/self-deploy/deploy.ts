import { execFile, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'

import { z } from 'zod'

import { configFromEnv } from '../ops/backup'
import {
  DEPLOY_LIMIT_MS,
  readServed,
  servedReason,
  type DeployCommand,
  type Served,
} from '../release-check/staging'

import { unitName } from './decide'
import { writeDrain, planPath, resultPath, type DeployResult } from './results'

/**
 * Moves production to one release (#1188), from a transient systemd unit of its own, so restarting the server and
 * the workers does not stop it: fetch the tag, check out the commit its gate passed on, install, build, back up,
 * migrate, restart, and wait for `/api/health` to serve that commit. Anything that fails once the checkout moved is
 * rolled back to the commit served before, rebuilt and restarted; the database is put back as the backup holds it
 * only when a migration did run.
 */

/** How long production has to serve the tag's commit after the restart. */
export const HEALTH_WAIT_MS = 180_000

/** Self-deploy only. Manual stops keep their full shutdown allowance. */
export const DRAIN_MS = 120_000
/** One allowance shared by forced stopping and verification. Recovery has its own allowance. */
const WORKER_CONTROL_MS = 15_000

/** Production's own health endpoint. */
export const PRODUCTION_URL = 'http://127.0.0.1:3000'

/** How many times the count of applied migrations is read after `db:migrate` before it is taken as unknown. */
export const MIGRATION_READS = 3

/** The production server's unit, and the pattern its workers' instances are found by. */
const SERVER_UNIT = 'aifactory.service'
const WORKER_PATTERN = 'aifactory-worker@*.service'

export const DEPLOY_PLAN = z.object({
  attemptId: z.number().int(),
  tag: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/),
  /** The commit the tag's gate passed on; a tag that points elsewhere now is not deployed. */
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  /** The commit production served then: a rollback goes back to it. */
  before: z.string().regex(/^[0-9a-f]{40}$/),
  /** The production checkout. */
  dir: z.string(),
  remote: z.string(),
  healthUrl: z.string(),
  waitMs: z.number().int().positive(),
  resultFile: z.string(),
})
export type DeployPlan = z.infer<typeof DEPLOY_PLAN>

export type DeployDeps = {
  recordDrain: (reason: string) => void
  run: DeployCommand
  served: () => Promise<Served>
  /** How many migrations the production database has applied. Throws when it cannot be read. */
  migrations: () => Promise<number>
  /**
   * Puts the production database back exactly as the dump at `backup` holds it (`restoreDump`), and returns the
   * name the migrated database is kept under. Production is stopped meanwhile.
   */
  restore: (backup: string) => Promise<string>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const short = (sha: string) => sha.slice(0, 12)
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The path of the dump `pnpm backup` printed in its last line (`{"event":"backup","path":...}`). */
export function backupPath(output: string): string | null {
  for (const line of output.trim().split('\n').reverse()) {
    try {
      const parsed = JSON.parse(line) as { event?: unknown; path?: unknown }
      if (parsed.event === 'backup' && typeof parsed.path === 'string') return parsed.path
    } catch {
      // pnpm prints its own lines before the script's.
    }
  }
  return null
}

/** The worker instances `systemctl list-units --plain --no-legend` names, one per line, unit first. */
export function workerUnits(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
    .filter((unit) => /^aifactory-worker@[^\s]+\.service$/.test(unit))
}

/** The worker instances already stopping (`deactivating` in the ACTIVE column): drained, never started again. */
export function stoppingUnits(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([unit, , active]) =>
        /^aifactory-worker@[^\s]+\.service$/.test(unit ?? '') && active === 'deactivating',
    )
    .map(([unit]) => unit!)
}

/** Every state in which a worker instance may still hold or run a job. */
const LIVE_STATES = '--state=active,activating,reloading,deactivating'

class WorkerReadError extends Error {}

/** Runs the deploy the plan describes and says how it ended. Never throws: a failure is the result. */
export async function runDeploy(
  plan: DeployPlan,
  deps: DeployDeps,
  env: NodeJS.ProcessEnv,
): Promise<DeployResult> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const step = async (args: [string, ...string[]], failure: string, signal?: AbortSignal) => {
    try {
      return await deps.run(args[0], args.slice(1), { cwd: plan.dir, env, signal })
    } catch (error) {
      // Git may include the configured remote URL in its diagnostics.
      if (args[0] === 'git' && args[1] === 'fetch') throw new Error(failure)
      throw new Error(`${failure}: ${message(error)}`)
    }
  }
  /** The instances that were running: started again at the end, whatever happened. */
  let workers: string[] = []
  /** Every instance the drain stops: the running ones and those already stopping, which may still hold a job. */
  let drained: string[] = []
  const restart = async () => {
    await step(['systemctl', '--user', 'restart', SERVER_UNIT], `could not restart ${SERVER_UNIT}`)
  }
  /** Waits for production to serve `sha`; the reason it does not, or nothing once it does. */
  const serves = async (sha: string, tag: string) => {
    const deadline = now() + plan.waitMs
    for (;;) {
      const served = await deps.served()
      const reason = servedReason(served, { tag, sha })
      if (!reason) return { reason: undefined, commit: sha }
      if (now() >= deadline)
        return {
          reason: reason.replace(/^staging/, 'production'),
          commit: 'commit' in served ? served.commit : null,
        }
      await sleep(2_000)
    }
  }

  let backup: string | null = null
  let migrated = false
  let unknownMigration = false
  let stopped = false
  let lastCountError = ''
  /** A count of the applied migrations; anything but a whole number from zero up is no count. */
  const count = async () => {
    const value = await deps.migrations()
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`the count of the applied migrations is not a number: ${value}`)
    return value
  }
  const countAgain = async () => {
    for (let read = 1; read <= MIGRATION_READS; read += 1) {
      try {
        return await count()
      } catch (error) {
        lastCountError = message(error)
        if (read < MIGRATION_READS) await sleep(5_000)
      }
    }
    return undefined
  }
  const failed = (reason: string, commitAfter: string | null = null): DeployResult => ({
    outcome: 'failed',
    reason,
    commitAfter,
    migrated,
    backup,
  })

  const blocked = (reason: string, commitAfter: string | null): DeployResult => ({
    outcome: 'blocked',
    reason,
    commitAfter,
    migrated: false,
    backup: null,
  })

  // Recheck the same inputs on both sides of the drain. Neither read replaces production.
  const preflight = async () => {
    try {
      await step(
        ['git', 'fetch', '--force', plan.remote, `refs/tags/${plan.tag}:refs/tags/${plan.tag}`],
        `could not fetch ${plan.tag} from the deployment remote`,
      )
      const tagged = (
        await step(['git', 'rev-parse', `refs/tags/${plan.tag}^{commit}`], 'could not read the tag')
      ).trim()
      if (tagged !== plan.commit)
        return blocked(
          `${plan.tag} points at ${short(tagged)}, not at ${short(plan.commit)}, the commit its gate passed on`,
          plan.before,
        )
    } catch (error) {
      return blocked(message(error), plan.before)
    }
    const live = await deps.served().catch((error) => ({ error: message(error) }))
    if ('error' in live) return blocked(`could not read production health: ${live.error}`, null)
    if (live.commit !== plan.before)
      return blocked('production no longer confirms the commit used for admission', live.commit)
  }

  // Terminate the systemctl client at the deadline. The stop it queued stays with systemd.
  const workerCommand = async (args: string[], failure: string, deadline: number) => {
    const remaining = deadline - now()
    const timeout = new Error(`${failure}: timed out`)
    if (remaining <= 0) throw timeout
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const output = await Promise.race([
        step(['systemctl', '--user', ...args], failure, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(timeout)
            controller.abort()
          }, remaining)
        }),
      ])
      if (now() >= deadline) throw timeout
      return output
    } finally {
      clearTimeout(timer)
    }
  }
  const listWorkers = (state: string, units: string[], failure: string, deadline: number) =>
    workerCommand(
      ['list-units', '--plain', '--no-legend', state, ...units],
      failure,
      deadline,
    ).then(
      (output) => {
        if (workerUnits(output).length !== output.split('\n').filter((line) => line.trim()).length)
          throw new WorkerReadError('could not parse the worker listing')
        return output
      },
      (error) => {
        throw new WorkerReadError(message(error))
      },
    )
  const liveWorkers = (failure: string, deadline: number) =>
    listWorkers(LIVE_STATES, [WORKER_PATTERN], failure, deadline)
  try {
    const listed = await liveWorkers('could not list the workers', now() + WORKER_CONTROL_MS)
    drained = workerUnits(listed)
    const stopping = stoppingUnits(listed)
    workers = drained.filter((unit) => !stopping.includes(unit))
    const changed = await preflight()
    if (changed) return changed
  } catch (error) {
    return blocked(message(error), plan.before)
  }

  const drain = async () => {
    const graceful = now() + DRAIN_MS
    const deadline = graceful + WORKER_CONTROL_MS
    let evidence = 'no workers were active'
    if (drained.length) {
      try {
        await workerCommand(['stop', ...drained], 'could not drain workers', graceful)
        evidence = 'workers drained within two minutes'
      } catch (error) {
        if (now() < graceful) throw error
        const remaining = workerUnits(
          await listWorkers(
            '--state=deactivating',
            drained,
            'could not read draining workers',
            deadline,
          ),
        )
        if (remaining.length)
          await workerCommand(
            ['kill', '--signal=SIGKILL', ...remaining],
            'could not stop remaining workers',
            deadline,
          )
        await workerCommand(['stop', ...drained], 'workers did not stop', deadline)
        evidence = `drain limit reached, stopped ${remaining.length} workers for lease redelivery`
      }
    }
    // Even a successful stop needs a fresh listing, including instances started during the drain.
    const left = workerUnits(
      await liveWorkers(
        'could not read the workers after the drain',
        Math.min(deadline, now() + WORKER_CONTROL_MS),
      ),
    )
    if (left.length) throw new Error(`workers still running after the drain: ${left.join(', ')}`)
    return evidence
  }
  const replace = async (): Promise<DeployResult> => {
    let why: string
    try {
      // The commit itself, never the tag: a tag can move after it was read.
      await step(
        ['git', 'checkout', '--detach', plan.commit],
        `could not check out ${plan.tag} (${short(plan.commit)})`,
      )
      await step(['pnpm', 'install', '--frozen-lockfile'], `the install of ${plan.tag} failed`)
      await step(['pnpm', 'build'], `the build of ${plan.tag} failed`)
      backup = backupPath(await step(['pnpm', 'backup'], 'the backup failed'))
      if (!backup) throw new Error('the backup did not say where it wrote the dump')
      let applied: number
      try {
        applied = await count()
      } catch (error) {
        throw new Error(`the migrations applied could not be counted: ${message(error)}`)
      }
      let migrateError: unknown
      try {
        await step(['pnpm', 'db:migrate'], `the migrations of ${plan.tag} failed`)
      } catch (error) {
        migrateError = error
      }
      // Whether the database changed is read from it, never guessed from the release's files. A count that cannot
      // be read is asked again; without an answer nothing is restored, since a restore loses what was written since
      // the backup, and the failure says so.
      const after = await countAgain()
      if (after === undefined) unknownMigration = true
      else if (after < applied) {
        unknownMigration = true
        lastCountError = `the count went down from ${applied} to ${after}`
      } else migrated = after > applied
      if (migrateError) throw migrateError
      await restart()
      const health = await serves(plan.commit, plan.tag)
      if (!health.reason)
        return {
          outcome: 'deployed',
          reason: `production serves ${plan.tag} (${short(plan.commit)})`,
          commitAfter: plan.commit,
          migrated,
          backup,
        }
      why = `${health.reason} within ${Math.round(plan.waitMs / 1000)} s`
    } catch (error) {
      why = message(error)
    }

    // Roll back to the commit served before.
    const unresolved = unknownMigration
      ? `; whether a migration ran could not be told (${lastCountError}), so the backup ${backup} was not restored: a person must check the database`
      : ''
    try {
      await step(
        ['git', 'checkout', '--detach', plan.before],
        `could not check out ${short(plan.before)}`,
      )
      await step(['pnpm', 'install', '--frozen-lockfile'], 'the install of the rollback failed')
      await step(['pnpm', 'build'], 'the build of the rollback failed')
      let restored = ''
      if (migrated) {
        if (!backup) throw new Error('a migration ran and there is no backup to restore')
        // Nothing may write while the database is replaced.
        stopped = true
        await step(
          ['systemctl', '--user', 'stop', SERVER_UNIT],
          'could not stop production to restore the backup',
        )
        try {
          const kept = await deps.restore(backup)
          restored = ` and the backup was restored (the migrated database is kept as ${kept})`
        } catch (error) {
          throw new Error(`the backup ${backup} could not be restored: ${message(error)}`)
        }
      }
      await restart()
      stopped = false
      const health = await serves(plan.before, 'the commit served before')
      if (health.reason)
        return failed(
          `${why}; the rollback did not come back: ${health.reason}${unresolved}`,
          health.commit,
        )
      if (unknownMigration)
        return failed(
          `${why}; production is back at ${short(plan.before)}${unresolved}`,
          plan.before,
        )
      return {
        outcome: 'rolled_back',
        reason: `${why}; production is back at ${short(plan.before)}${restored}`,
        commitAfter: plan.before,
        migrated,
        backup,
      }
    } catch (error) {
      let after = ''
      // Production was stopped for the restore: it is started again rather than left down.
      if (stopped)
        after = await restart().then(
          () => '; production was started again on what the database holds now',
          (restartError) => `; production could not be started again: ${message(restartError)}`,
        )
      return failed(`${why}; the rollback failed: ${message(error)}${after}${unresolved}`)
    }
  }
  let result: DeployResult
  let evidence: string | undefined
  try {
    evidence = await drain()
    deps.recordDrain(evidence)
    // A manual deployment during the drain invalidates both ancestry and the rollback target.
    const changed = await preflight()
    result = { ...(changed ?? (await replace())), drain: evidence }
  } catch (error) {
    const reason = message(error)
    result =
      error instanceof WorkerReadError ? blocked(reason, plan.before) : failed(reason, plan.before)
    result.drain = evidence ?? `drain failed: ${reason}`
    if (!evidence) {
      try {
        deps.recordDrain(result.drain)
      } catch (writeError) {
        result.reason += `. Could not record the drain: ${message(writeError)}`
      }
    }
  }
  // Start the exact instances we stopped, even if deployment or recovery failed.
  if (workers.length) {
    try {
      await workerCommand(
        ['start', ...workers],
        'could not start workers',
        now() + WORKER_CONTROL_MS,
      )
    } catch (error) {
      // Worker recovery cannot change what production serves or whether a refusal is retryable.
      return { ...result, reason: `${result.reason}. ${message(error)}` }
    }
  }
  return result
}

/** The last lines a failed command printed. */
const tail = (text: string, lines = 5) => text.trim().split('\n').slice(-lines).join('\n')

export const runCommand: DeployCommand = (command, args, { cwd, env, signal }) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd,
        env,
        signal,
        killSignal: signal ? 'SIGKILL' : 'SIGTERM',
        timeout: DEPLOY_LIMIT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout))
        reject(new Error(tail(String(stderr)) || error.message))
      },
    )
  })

const psql = (env: NodeJS.ProcessEnv, db: string, query: string) => {
  const c = configFromEnv(env)
  const run = spawnSync(
    'docker',
    ['exec', c.container, 'psql', '-U', c.user, '-d', db, '-tAc', query],
    {
      encoding: 'utf8',
    },
  )
  if (run.error) throw run.error
  if (run.status !== 0)
    throw new Error(tail(String(run.stderr ?? '')) || `psql exited ${run.status}`)
  return String(run.stdout).trim()
}

/** How many migrations Drizzle recorded as applied in the production database. */
export async function migrationsApplied(env: NodeJS.ProcessEnv): Promise<number> {
  const c = configFromEnv(env)
  return parseCount(psql(env, c.db, 'select count(*) from drizzle.__drizzle_migrations'))
}

/** A count as psql prints it: digits only. Anything else, an empty answer above all, is no count. */
export function parseCount(output: string): number {
  const text = output.trim()
  if (!/^\d{1,9}$/.test(text))
    throw new Error(`the count of the applied migrations is not a number: ${JSON.stringify(text)}`)
  return Number(text)
}

/** What `restoreDump` asks of Postgres: a statement on a database, and a dump read into one. */
export type RestoreIo = {
  sql: (db: string, query: string) => Promise<string>
  pgRestore: (dump: number, db: string) => Promise<void>
}

/** `RestoreIo` inside the production Postgres container, as `pnpm backup` reaches it. */
export function containerIo(env: NodeJS.ProcessEnv): RestoreIo {
  const c = configFromEnv(env)
  return {
    sql: async (db, query) => psql(env, db, query),
    pgRestore: async (dump, db) => {
      const run = spawnSync(
        'docker',
        [
          'exec',
          '-i',
          c.container,
          'pg_restore',
          '--no-owner',
          '--exit-on-error',
          '-U',
          c.user,
          '-d',
          db,
        ],
        { stdio: [dump, 'ignore', 'pipe'] },
      )
      if (run.error) throw run.error
      if (run.status !== 0)
        throw new Error(tail(String(run.stderr ?? '')) || `pg_restore exited ${run.status}`)
    },
  }
}

/** A database name Postgres keeps as written when unquoted: lower case, plain, and at most 63 bytes. */
const PLAIN_DATABASE = /^[a-z_][a-z0-9_]{0,62}$/

/**
 * Puts the production database back exactly as the dump holds it, so a table or a migration record the failed
 * release added is gone too, without ever leaving production with less than it had. The dump is opened and restored
 * whole into a database this call creates (`aifactory_restore_<stamp>`; creating it fails, and nothing is touched,
 * when one of that name exists), and only a database this call created is ever dropped. A dump that cannot be opened
 * or restored changes nothing of production's. Only then is production's database renamed aside
 * (`aifactory_kept_<stamp>`, never dropped) and the restored one renamed into its place; a second rename that fails
 * puts the first back. Returns the name the migrated database is kept as.
 */
export async function restoreDump(
  backup: string,
  db: string,
  io: RestoreIo,
  stamp = Date.now(),
): Promise<string> {
  if (!PLAIN_DATABASE.test(db))
    throw new Error(`${db} is not a plain database name of at most 63 lower-case characters`)
  if (!Number.isSafeInteger(stamp) || stamp < 0) throw new Error(`${stamp} is not a stamp`)
  // Short, so Postgres never truncates them, and never the production name.
  const scratch = `aifactory_restore_${stamp}`
  const kept = `aifactory_kept_${stamp}`
  if (scratch === db || kept === db) throw new Error(`${db} is a name the restore uses for itself`)
  const dropScratch = () =>
    io.sql('postgres', `drop database if exists ${scratch} with (force)`).catch(() => '')
  const dump = openSync(backup, 'r')
  try {
    await io.sql('postgres', `create database ${scratch}`)
    try {
      await io.pgRestore(dump, scratch)
    } catch (error) {
      await dropScratch()
      throw new Error(
        `the dump could not be restored, and the production database was not touched: ${message(error)}`,
      )
    }
  } finally {
    closeSync(dump)
  }
  try {
    await io.sql(
      'postgres',
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${db}' and pid <> pg_backend_pid()`,
    )
    await io.sql('postgres', `alter database ${db} rename to ${kept}`)
  } catch (error) {
    await dropScratch()
    throw new Error(
      `the production database could not be set aside, and was not touched: ${message(error)}`,
    )
  }
  try {
    await io.sql('postgres', `alter database ${scratch} rename to ${db}`)
  } catch (error) {
    await io.sql('postgres', `alter database ${kept} rename to ${db}`)
    throw new Error(
      `the restored database could not take the place of production's, which was put back: ${message(error)}`,
    )
  }
  return kept
}

/** The environment production's units run with: theirs, then what its `.env.local` sets. */
export function productionEnv(dir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = join(dir, '.env.local')
  const own = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}
  return {
    ...env,
    DATABASE_URL: env.DATABASE_URL || 'postgres://factory:factory@localhost:54329/factory',
    ...own,
  }
}

export const deployRemote = (env: NodeJS.ProcessEnv) =>
  env.FACTORY_SELF_DEPLOY_REMOTE?.trim() || 'origin'

/**
 * Starts the deploy in a transient unit (`aifactory-self-deploy-<tag>`): the plan is written next to where the
 * result will be, and the unit runs `runner.ts` of this checkout, which loads all it needs before the checkout
 * moves. Throws when systemd does not start it.
 */
export async function launchDeploy(
  input: Omit<DeployPlan, 'resultFile' | 'healthUrl' | 'waitMs' | 'dir' | 'remote'>,
  options: { stateDir: string; env: NodeJS.ProcessEnv; dir?: string },
  run: DeployCommand = runCommand,
): Promise<string> {
  const dir = options.dir ?? process.cwd()
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 })
  const plan: DeployPlan = {
    ...input,
    dir,
    remote: deployRemote(options.env),
    healthUrl: options.env.FACTORY_SELF_DEPLOY_HEALTH_URL?.trim() || PRODUCTION_URL,
    waitMs: HEALTH_WAIT_MS,
    resultFile: resultPath(options.stateDir, input.attemptId),
  }
  const file = planPath(options.stateDir, input.attemptId)
  writeFileSync(file, JSON.stringify(plan) + '\n', { mode: 0o600 })
  const unit = unitName(plan.tag)
  await run(
    'systemd-run',
    [
      '--user',
      `--unit=${unit}`,
      '--collect',
      '--no-block',
      `--working-directory=${dir}`,
      `--setenv=PATH=${options.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
      join(dir, 'node_modules', '.bin', 'tsx'),
      join(dir, 'src', 'server', 'self-deploy', 'runner.ts'),
      file,
    ],
    { cwd: dir, env: options.env },
  )
  return unit
}

/** The deps of a real deploy. */
export const realDeps = (plan: DeployPlan, env: NodeJS.ProcessEnv): DeployDeps => ({
  recordDrain: (reason) => writeDrain(plan.resultFile, reason),
  run: runCommand,
  served: () => readServed(plan.healthUrl),
  migrations: () => migrationsApplied(env),
  restore: async (backup) => restoreDump(backup, configFromEnv(env).db, containerIo(env)),
})

/**
 * Whether a unit is active, as `systemctl --user is-active` says: true while it runs, false once it is inactive,
 * failed or gone, null when systemd could not be asked.
 */
export async function unitActive(unit: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile(
      'systemctl',
      ['--user', 'is-active', unit],
      { timeout: WORKER_CONTROL_MS, killSignal: 'SIGKILL' },
      (error, stdout) => {
        // An inactive service exits nonzero. A killed client cannot confirm inactivity.
        if (error && (error.killed || error.signal || typeof error.code !== 'number'))
          return resolve(null)
        const state = stdout.trim()
        if (['active', 'activating', 'deactivating', 'reloading'].includes(state))
          return resolve(true)
        if (['inactive', 'failed'].includes(state)) return resolve(false)
        resolve(null)
      },
    )
  })
}
