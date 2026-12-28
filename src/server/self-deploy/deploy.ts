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

import { isInvocation, recordDrainSql } from './drain-record'
import { unitName } from './decide'
import { planPath, resultPath, type DeployResult } from './results'

/**
 * Moves production to one release (#1188), from a transient systemd unit of its own, so restarting the server and
 * the workers does not stop it: fetch the tag, check out the commit its gate passed on, install, build, back up,
 * migrate, restart, and wait for `/api/health` to serve that commit. Anything that fails once the checkout moved is
 * rolled back to the commit served before, rebuilt and restarted; the database is put back as the backup holds it
 * only when a migration did run.
 */

/** How long production has to serve the tag's commit after the restart. */
export const HEALTH_WAIT_MS = 180_000

/** Production's own health endpoint. */
export function productionHealthUrl(env: NodeJS.ProcessEnv) {
  const explicit = env.FACTORY_SELF_DEPLOY_HEALTH_URL?.trim()
  if (explicit) return explicit
  const port = env.PORT?.trim() || '3000'
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error('Invalid production PORT')
  return `http://127.0.0.1:${port}`
}

/** How many times the count of applied migrations is read after `db:migrate` before it is taken as unknown. */
export const MIGRATION_READS = 3

/** The production server's unit, and the pattern its workers' instances are found by. */
const SERVER_UNIT = 'loopfactory.service'
const WORKER_PATTERN = 'loopfactory-worker@*.service'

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

type ConfirmDrain = (signal: AbortSignal, invocation: string) => Promise<void>

export type DeployDeps = {
  run: DeployCommand
  recordDrain: (
    attemptId: number,
    signal: AbortSignal,
    invocations: string[],
  ) => Promise<ConfirmDrain>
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
    .filter((unit) => /^loopfactory-worker@[^\s]+\.service$/.test(unit))
}

export const DRAIN_MS = 120_000
const FORCE_RESERVE_MS = 10_000

function workerProperties(block: string) {
  const fields = new Map<string, string>()
  for (const line of block.split('\n')) {
    const [name, value, extra] = line.split('=')
    if (!name || value === undefined || extra !== undefined || fields.has(name))
      throw new Error('Invalid worker properties during drain')
    fields.set(name, value)
  }
  return fields
}

// Read named properties together. A unit with only leftover children has no live job owner.
function drainTargets(output: string, expected: string[]) {
  const missing = new Set(expected)
  const targets: { unit: string; invocation?: string }[] = []
  for (const block of output.trim().split(/\n\n+/)) {
    const fields = workerProperties(block)
    const unit = fields.get('Id')
    const state = fields.get('ActiveState')
    const pid = fields.get('MainPID')
    const id = fields.get('InvocationID')
    if (!unit || !missing.delete(unit) || !state)
      throw new Error('Invalid worker state during drain')
    if (state === 'inactive' || state === 'failed') continue
    if (!['active', 'activating', 'reloading', 'deactivating'].includes(state))
      throw new Error('Unknown worker state during drain')
    if (pid === '0') targets.push({ unit })
    else if (pid && /^[1-9]\d*$/.test(pid) && id && isInvocation(id))
      targets.push({ unit, invocation: id })
    else throw new Error('Missing worker identity during drain')
  }
  if (missing.size) throw new Error('Missing worker state during drain')
  return targets
}

/** All workers share one clock, even when the systemd bus hangs. */
export async function drainWorkers(
  deps: Pick<DeployDeps, 'run' | 'now' | 'sleep'>,
  dir: string,
  env: NodeJS.ProcessEnv,
  workers: string[],
  beforeKill?: (signal: AbortSignal, invocations: string[]) => Promise<ConfirmDrain>,
) {
  const now = deps.now ?? Date.now
  const deadline = now() + DRAIN_MS
  const forceBy = deadline - 3000
  const stopAt = deadline - FORCE_RESERVE_MS
  async function bounded<T>(until: number, run: (signal: AbortSignal) => Promise<T>) {
    const remaining = until - now()
    const expired = new Error('worker drain deadline reached')
    if (remaining <= 0) throw expired
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(expired)
        controller.abort()
      }, remaining)
    })
    try {
      const answer = await Promise.race([run(controller.signal), timeout])
      if (now() > until) throw expired
      return answer
    } finally {
      clearTimeout(timer)
    }
  }
  const control = (until: number, ...args: string[]) =>
    bounded(until, (signal) =>
      deps.run('systemctl', ['--user', ...args], { cwd: dir, env, signal }),
    )
  try {
    workers.push(
      ...workerUnits(
        await control(
          stopAt,
          'list-units',
          '--plain',
          '--no-legend',
          '--state=active,activating,reloading,deactivating',
          WORKER_PATTERN,
        ),
      ),
    )
    if (!workers.length) return
    // Replace any queued restart even when the unit is already stopping. Only resume after health.
    await control(stopAt, 'stop', '--no-block', '--job-mode=replace', ...workers)
    const wait =
      deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    let draining = workers
    while (now() < stopAt) {
      const states = await control(forceBy, 'show', '--property=ActiveState', '--value', ...workers)
      const values = states.trim().split(/\s+/)
      if (values.length !== workers.length) throw new Error('Missing worker state during drain')
      draining = workers.filter((_, i) => !['inactive', 'failed'].includes(values[i]))
      if (!draining.length) return
      if (now() < stopAt) await bounded(forceBy, () => wait(Math.min(1000, stopAt - now())))
    }
    // A worker may have crashed during the last wait while its job still has a live lease.
    let targets: { unit: string; invocation?: string }[] = draining.map((unit) => ({ unit }))
    if (beforeKill) {
      const states = await control(
        forceBy,
        'show',
        '--property=Id,ActiveState,MainPID,InvocationID',
        ...draining,
      )
      targets = drainTargets(states, draining)
      if (!targets.length) return
    }
    const ids = targets.flatMap((target) => (target.invocation ? [target.invocation] : []))
    if (new Set(ids).size !== ids.length) throw new Error('Duplicate worker invocation')
    const confirm =
      beforeKill && ids.length
        ? await bounded(forceBy, (signal) => beforeKill(signal, ids))
        : undefined
    // Each kill has its own outcome. Confirm it immediately, leaving time for confirmation
    // even if another unit hangs. Recovery must wait for all confirmations to settle.
    const killBy = confirm ? forceBy - 2000 : forceBy
    const results = await Promise.allSettled(
      targets.map(async ({ unit, invocation }) => {
        // systemd can signal the main process and still fail on auxiliary processes.
        // Check the actual outcome even on a zero exit, before confirming this invocation.
        let killError = ''
        try {
          await control(killBy, 'kill', '--signal=KILL', unit)
        } catch (error) {
          killError = message(error) + ': '
        }
        try {
          for (;;) {
            const output = await control(killBy, 'show', '--property=ActiveState,MainPID', unit)
            const fields = workerProperties(output.trim())
            const state = fields.get('ActiveState')
            const pid = fields.get('MainPID')
            if (!state || !pid || !/^\d+$/.test(pid))
              throw new Error('Invalid worker state after kill')
            if ((state === 'inactive' || state === 'failed') && pid === '0') break
            await bounded(killBy, () => wait(Math.min(100, killBy - now())))
          }
        } catch (error) {
          throw new Error(`${unit}: ${killError}${message(error)}`)
        }
        if (confirm && invocation) await bounded(forceBy, (signal) => confirm(signal, invocation))
      }),
    )
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [message(result.reason)] : [],
    )
    if (errors.length) throw new Error(errors.join('; '))
    await control(forceBy, 'stop', ...workers)
  } catch (error) {
    if (workers.length) {
      try {
        await control(deadline, 'restart', '--no-block', ...workers)
      } catch (recovery) {
        throw new Error(message(error) + '; worker restart failed: ' + message(recovery))
      }
    }
    throw error
  }
}

/** Runs the deploy the plan describes and says how it ended. Never throws: a failure is the result. */
export async function runDeploy(
  plan: DeployPlan,
  deps: DeployDeps,
  env: NodeJS.ProcessEnv,
): Promise<DeployResult> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const step = async (args: [string, ...string[]], failure: string) => {
    try {
      return await deps.run(args[0], args.slice(1), { cwd: plan.dir, env })
    } catch (error) {
      throw new Error(`${failure}: ${message(error)}`)
    }
  }
  const workers: string[] = []
  // Named one by one: a stopped template instance may no longer match a pattern.
  const restart = async () => {
    await step(['systemctl', '--user', 'restart', SERVER_UNIT], `could not restart ${SERVER_UNIT}`)
  }
  // An older rollback checkout may have no pruning script. Cleanup must never trigger rollback.
  const pruneAssets = async () => {
    await step(['pnpm', 'run', '--if-present', 'assets:prune'], 'asset cleanup failed').catch(
      (error) => console.warn(message(error)),
    )
  }
  const resumeWorkers = async () => {
    if (workers.length > 0)
      await step(
        ['systemctl', '--user', 'restart', '--no-block', ...workers],
        'could not restart the workers',
      )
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

  const checkRemoteTag = async (): Promise<DeployResult | undefined> => {
    try {
      await step(
        ['git', 'fetch', '--force', plan.remote, `refs/tags/${plan.tag}:refs/tags/${plan.tag}`],
        `could not fetch ${plan.tag} from ${plan.remote}`,
      )
      const tagged = (
        await step(['git', 'rev-parse', `refs/tags/${plan.tag}^{commit}`], 'could not read the tag')
      ).trim()
      if (!/^[0-9a-f]{40}$/.test(tagged)) throw new Error('could not read the tag commit')
      if (tagged !== plan.commit)
        return failed(
          `${plan.tag} points at ${short(tagged)}, not at ${short(plan.commit)}, the commit its gate passed on`,
          plan.before,
        )
      return undefined
    } catch (error) {
      return { ...failed(message(error), plan.before), outcome: 'read_failed' }
    }
  }
  const initial = await checkRemoteTag()
  if (initial) return initial

  try {
    await drainWorkers(deps, plan.dir, env, workers, (signal, invocations) =>
      deps.recordDrain(plan.attemptId, signal, invocations),
    )
  } catch (error) {
    return failed('Could not drain workers: ' + message(error), plan.before)
  }

  // The drain can outlast a tag update. Only the exact authorized SHA may enter checkout.
  const rejected = await checkRemoteTag()
  if (rejected) {
    try {
      await resumeWorkers()
    } catch (error) {
      return failed(rejected.reason + '; ' + message(error), plan.before)
    }
    return rejected
  }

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
    if (!health.reason) {
      await pruneAssets()
      await resumeWorkers()
      return {
        outcome: 'deployed',
        reason: `production serves ${plan.tag} (${short(plan.commit)})`,
        commitAfter: plan.commit,
        migrated,
        backup,
      }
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
    if (!health.reason) await pruneAssets()
    await resumeWorkers()
    if (health.reason)
      return failed(
        `${why}; the rollback did not come back: ${health.reason}${unresolved}`,
        health.commit,
      )
    if (unknownMigration)
      return failed(`${why}; production is back at ${short(plan.before)}${unresolved}`, plan.before)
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
    after += await resumeWorkers().then(
      () => '',
      (e) => '; ' + message(e),
    )
    return failed(`${why}; the rollback failed: ${message(error)}${after}${unresolved}`)
  }
}

/** The last lines a failed command printed. */
const tail = (text: string, lines = 5) => text.trim().split('\n').slice(-lines).join('\n')

export const runCommand: DeployCommand = (command, args, { cwd, env, signal }) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, env, signal, timeout: DEPLOY_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 },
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
 * whole into a database this call creates (`loopfactory_restore_<stamp>`; creating it fails, and nothing is touched,
 * when one of that name exists), and only a database this call created is ever dropped. A dump that cannot be opened
 * or restored changes nothing of production's. Only then is production's database renamed aside
 * (`loopfactory_kept_<stamp>`, never dropped) and the restored one renamed into its place; a second rename that fails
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
  const scratch = `loopfactory_restore_${stamp}`
  const kept = `loopfactory_kept_${stamp}`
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

/**
 * Starts the deploy in a transient unit (`loopfactory-self-deploy-<tag>`): the plan is written next to where the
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
    remote: options.env.FACTORY_SELF_DEPLOY_REMOTE?.trim() || 'origin',
    healthUrl: productionHealthUrl(options.env),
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
  run: runCommand,
  recordDrain: async (attemptId, signal, invocations) => {
    const c = configFromEnv(env)
    const { record, confirm } = recordDrainSql(attemptId, invocations)
    const execute = async (query: string, signal: AbortSignal) => {
      await runCommand(
        'docker',
        [
          'exec',
          c.container,
          'psql',
          '-U',
          c.user,
          '-d',
          c.db,
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          query,
        ],
        { cwd: plan.dir, env, signal },
      )
    }
    await execute(record, signal)
    return (confirmationSignal, invocation) => execute(confirm(invocation), confirmationSignal)
  },
  served: () => readServed(plan.healthUrl),
  migrations: () => migrationsApplied(env),
  restore: async (backup) => restoreDump(backup, configFromEnv(env).db, containerIo(env)),
})

/**
 * Whether a unit is active, as `systemctl --user is-active` says: true while it runs, false once it is inactive,
 * failed or gone, null when systemd could not be asked.
 */
export async function unitActive(unit: string): Promise<boolean | null> {
  const run = spawnSync('systemctl', ['--user', 'is-active', unit], { encoding: 'utf8' })
  if (run.error) return null
  const state = String(run.stdout).trim()
  if (['active', 'activating', 'deactivating', 'reloading'].includes(state)) return true
  if (['inactive', 'failed'].includes(state)) return false
  return null
}
