import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * The gate of a self-deploy (#1188): a file outside the checkout and the database. While it is shut, the server takes
 * no cron tick (`mainProcessCronLock`) and answers no panel route (`ownerOnly`), the workers and the tunnel are
 * stopped, so production may run the new build to show it serves while nothing writes, and a rollback that restores
 * the backup erases nothing anyone was told was kept. A gate a deploy left behind opens by itself at `until`.
 */

/** As long as the unit of a deploy may live (`UNIT_LIMIT_SECONDS` in `apply.ts`). */
export const GATE_LIMIT_MS = 8 * 3_600_000

/** Where plans, results and the gate are kept: `FACTORY_SELF_DEPLOY_STATE_DIR`, or the user's state directory. */
export const stateDirOf = (env: NodeJS.ProcessEnv) =>
  env.FACTORY_SELF_DEPLOY_STATE_DIR?.trim() ||
  join(env.HOME || homedir(), '.local', 'state', 'aifactory', 'self-deploy')

export const gatePath = (env: NodeJS.ProcessEnv) => join(stateDirOf(env), 'gate.json')

export function shutGate(env: NodeJS.ProcessEnv, attemptId: number, now = Date.now()) {
  const path = gatePath(env)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const until = new Date(now + GATE_LIMIT_MS).toISOString()
  writeFileSync(`${path}.tmp`, JSON.stringify({ attemptId, until }) + '\n', { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

export function openGate(env: NodeJS.ProcessEnv) {
  rmSync(gatePath(env), { force: true })
}

/**
 * Whether a deploy holds the gate now. No file, or one past its `until`, is open; a file that cannot be read as a
 * gate is open too, so a broken file never stops the factory's crons for good.
 */
export function gateShut(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): boolean {
  let text: string
  try {
    text = read(gatePath(env))
  } catch {
    return false
  }
  try {
    const { until } = JSON.parse(text) as { until?: unknown }
    return typeof until === 'string' && Date.parse(until) > now
  } catch {
    return false
  }
}
