import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type { DeployCommand, Served } from '../dogfood/staging'

/**
 * The deploy of production to one release (#1188), run by the transient unit `apply.ts` starts, never by the server:
 * it restarts the server and the workers, so it cannot live in either. It moves the production checkout to the
 * tag, installs, builds, backs up, migrates and restarts, then waits for `/api/health` to serve the tag's commit.
 * Anything that fails after the checkout moved takes production back to the commit it served before: checkout,
 * install, build, the backup restored only when a migration ran, restart. It writes its result to a file, never to
 * the database it may restore, and the next pass of the `self-deploy` cron records it.
 */

/** How long production has to serve the tag's commit after the restart. */
export const HEALTH_WAIT_MS = 180_000
export const HEALTH_POLL_MS = 3_000
export const SERVICE = 'aifactory.service'
export const WORKERS = 'aifactory-worker@*.service'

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
  outcome: 'deployed' | 'rolled_back' | 'failed'
  /** The commit production is left on, when known. */
  after: string | null
  reason: string
}

export type DeployDeps = {
  run: DeployCommand
  env: NodeJS.ProcessEnv
  /** What production's `/api/health` says it serves. */
  served: () => Promise<Served>
  /** `pnpm backup`: returns the dump it made. */
  backup: () => Promise<string>
  /** Restores the database from that dump. */
  restore: (dump: string) => Promise<void>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Waits for production to serve `sha`; the reason it does not, or nothing once it does. */
async function untilServed(deps: DeployDeps, sha: string): Promise<string | undefined> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline = now() + (deps.waitMs ?? HEALTH_WAIT_MS)
  for (;;) {
    const served = await deps.served()
    if ('commit' in served && served.commit === sha) return undefined
    if (now() >= deadline)
      return 'error' in served
        ? `/api/health did not answer: ${served.error}`
        : `/api/health serves ${served.commit ?? 'no named commit'}, not ${sha}`
    await sleep(HEALTH_POLL_MS)
  }
}

export async function selfDeploy(plan: DeployPlan, deps: DeployDeps): Promise<DeployResult> {
  const step = async (args: [string, ...string[]], what: string) => {
    try {
      return await deps.run(args[0], args.slice(1), { cwd: plan.root, env: deps.env })
    } catch (error) {
      throw new Error(`${what}: ${message(error)}`)
    }
  }
  const restart = async () => {
    await step(['systemctl', '--user', 'restart', SERVICE], `could not restart ${SERVICE}`)
    // The workers drain their runs, so they are not waited for: the cron holds deploys while one is busy.
    await step(
      ['systemctl', '--user', 'restart', '--no-block', WORKERS],
      'could not restart the workers',
    )
  }
  const result = (outcome: DeployResult['outcome'], after: string | null, reason: string) => ({
    attemptId: plan.attemptId,
    outcome,
    after,
    reason,
  })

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
  } catch (error) {
    return result('failed', plan.before, `${message(error)}; nothing changed`)
  }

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
    await restart()
    const unhealthy = await untilServed(deps, plan.sha)
    if (!unhealthy) return result('deployed', plan.sha, `production serves ${plan.tag}`)
    failure = `production did not serve ${plan.tag} in time: ${unhealthy}`
  } catch (error) {
    failure = message(error)
  }

  // Back to what production served before.
  try {
    await step(['git', 'checkout', '--detach', plan.before], `could not check out ${plan.before}`)
    await step(
      ['pnpm', 'install', '--frozen-lockfile'],
      'the install of the previous commit failed',
    )
    await step(['pnpm', 'build'], 'the build of the previous commit failed')
    if (migrated) {
      if (!dump) throw new Error('a migration ran and no backup was made')
      // The restore drops the database, so nothing may hold a connection to it.
      await step(
        ['systemctl', '--user', 'stop', SERVICE, WORKERS],
        'could not stop the services before the restore',
      )
      try {
        await deps.restore(dump)
      } catch (error) {
        throw new Error(`the restore of ${dump} failed: ${message(error)}`)
      }
    }
    await restart()
    const unhealthy = await untilServed(deps, plan.before)
    if (unhealthy) throw new Error(`the previous commit did not come back: ${unhealthy}`)
  } catch (error) {
    return result(
      'failed',
      null,
      `${failure}; the rollback to ${plan.before} failed too: ${message(error)}`,
    )
  }
  const restored = migrated ? `, database restored from ${dump}` : ''
  return result('rolled_back', plan.before, `${failure}; rolled back to ${plan.before}${restored}`)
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
    const known = ['deployed', 'rolled_back', 'failed'] as const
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
