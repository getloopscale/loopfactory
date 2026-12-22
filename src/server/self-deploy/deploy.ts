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
import { planPath, resultPath, type DeployResult } from './results'

/**
 * Moves production to one release (#1188), from a transient systemd unit of its own, so restarting the server and
 * the workers does not stop it: fetch the tag, check it out detached, install, build, back up, migrate, restart, and
 * wait for `/api/health` to serve the tag's commit. Anything that fails once the checkout moved is rolled back to the
 * commit served before, rebuilt and restarted; the backup is restored only when the release brought a migration.
 */

/** How long production has to serve the tag's commit after the restart. */
export const HEALTH_WAIT_MS = 180_000

/** Production's own health endpoint. */
export const PRODUCTION_URL = 'http://127.0.0.1:3000'

/** The production units, restarted after the build. The workers wait for their run, so they are not waited for. */
const SERVER_UNIT = 'aifactory.service'
const WORKER_UNITS = 'aifactory-worker@*.service'

export const DEPLOY_PLAN = z.object({
  attemptId: z.number().int(),
  tag: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/),
  /** The commit the tag pointed at when the deploy was decided; a tag that moved since is not deployed. */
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
  run: DeployCommand
  served: () => Promise<Served>
  /** Restores the dump at `backup` over the production database. */
  restore: (backup: string) => Promise<void>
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

/** Runs the deploy the plan describes and says how it ended. Never throws: a failure is the result. */
export async function runDeploy(
  plan: DeployPlan,
  deps: DeployDeps,
  env: NodeJS.ProcessEnv,
): Promise<DeployResult> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const run = (args: [string, ...string[]]) =>
    deps.run(args[0], args.slice(1), { cwd: plan.dir, env })
  const step = async (args: [string, ...string[]], failure: string) => {
    try {
      return await run(args)
    } catch (error) {
      throw new Error(`${failure}: ${message(error)}`)
    }
  }
  const restart = async () => {
    await step(['systemctl', '--user', 'restart', SERVER_UNIT], `could not restart ${SERVER_UNIT}`)
    await step(
      ['systemctl', '--user', 'restart', '--no-block', WORKER_UNITS],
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
  const failed = (reason: string, commitAfter: string | null = null): DeployResult => ({
    outcome: 'failed',
    reason,
    commitAfter,
    migrated,
    backup,
  })

  // Before the checkout moves nothing has changed, so a failure there needs no rollback.
  try {
    await step(
      ['git', 'fetch', '--force', plan.remote, `refs/tags/${plan.tag}:refs/tags/${plan.tag}`],
      `could not fetch ${plan.tag} from ${plan.remote}`,
    )
    const tagged = (
      await step(['git', 'rev-parse', `refs/tags/${plan.tag}^{commit}`], 'could not read the tag')
    ).trim()
    if (tagged !== plan.commit)
      return failed(
        `${plan.tag} points at ${short(tagged)}, not at ${short(plan.commit)} as when the deploy was decided`,
        plan.before,
      )
  } catch (error) {
    return failed(message(error), plan.before)
  }

  let why: string
  try {
    await step(
      ['git', 'checkout', '--detach', `refs/tags/${plan.tag}^{commit}`],
      `could not check out ${plan.tag}`,
    )
    // A release that adds a migration changes the database: only then does a rollback restore the backup.
    const added = await step(
      [
        'git',
        'diff',
        '--name-only',
        '--diff-filter=A',
        plan.before,
        plan.commit,
        '--',
        'drizzle/*.sql',
      ],
      'could not list the migrations of the release',
    )
    const bringsMigration = added.trim().length > 0
    await step(['pnpm', 'install', '--frozen-lockfile'], `the install of ${plan.tag} failed`)
    await step(['pnpm', 'build'], `the build of ${plan.tag} failed`)
    backup = backupPath(await step(['pnpm', 'backup'], 'the backup failed'))
    if (!backup) throw new Error('the backup did not say where it wrote the dump')
    // Set before the step: a migration that fails half way may have changed the database too.
    migrated = bringsMigration
    await step(['pnpm', 'db:migrate'], `the migrations of ${plan.tag} failed`)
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
  try {
    await step(
      ['git', 'checkout', '--detach', plan.before],
      `could not check out ${short(plan.before)}`,
    )
    await step(['pnpm', 'install', '--frozen-lockfile'], 'the install of the rollback failed')
    await step(['pnpm', 'build'], 'the build of the rollback failed')
    if (migrated) {
      if (!backup) throw new Error('a migration ran and there is no backup to restore')
      // Nothing may write while the database is replaced.
      await step(
        ['systemctl', '--user', 'stop', SERVER_UNIT, WORKER_UNITS],
        'could not stop production to restore the backup',
      )
      try {
        await deps.restore(backup)
      } catch (error) {
        throw new Error(`the backup ${backup} could not be restored: ${message(error)}`)
      }
    }
    await restart()
    const health = await serves(plan.before, 'the commit served before')
    if (health.reason)
      return failed(`${why}; the rollback did not come back: ${health.reason}`, health.commit)
    return {
      outcome: 'rolled_back',
      reason: `${why}; production is back at ${short(plan.before)}${migrated ? ' and the backup was restored' : ''}`,
      commitAfter: plan.before,
      migrated,
      backup,
    }
  } catch (error) {
    return failed(`${why}; the rollback failed: ${message(error)}`)
  }
}

/** The last lines a failed command printed. */
const tail = (text: string, lines = 5) => text.trim().split('\n').slice(-lines).join('\n')

export const runCommand: DeployCommand = (command, args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, env, timeout: DEPLOY_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout))
        reject(new Error(tail(String(stderr)) || error.message))
      },
    )
  })

/** Restores a dump over the production database, inside its Postgres container, as `pnpm backup` made it. */
export async function restoreDump(backup: string, env: NodeJS.ProcessEnv) {
  const c = configFromEnv(env)
  const fd = openSync(backup, 'r')
  try {
    const run = spawnSync(
      'docker',
      [
        'exec',
        '-i',
        c.container,
        'pg_restore',
        '--clean',
        '--if-exists',
        '--no-owner',
        '-U',
        c.user,
        '-d',
        c.db,
      ],
      { stdio: [fd, 'ignore', 'pipe'] },
    )
    if (run.error) throw run.error
    if (run.status !== 0) throw new Error(tail(String(run.stderr ?? '')) || `exit ${run.status}`)
  } finally {
    closeSync(fd)
  }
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
    remote: options.env.FACTORY_SELF_DEPLOY_REMOTE?.trim() || 'origin',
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
  run: runCommand,
  served: () => readServed(plan.healthUrl),
  restore: async (backup) => restoreDump(backup, env),
})
