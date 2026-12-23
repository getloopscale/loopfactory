import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'

/**
 * Where a deploy's transient unit says how it ended (#1188). The result is a file outside the database: a rollback
 * may restore a backup taken before the attempt's row changed, and the server that would write the row is the one
 * the deploy restarts. The next pass of the cron reads it and settles the row.
 */

/**
 * How long an attempt may go without a result. A deploy installs, builds, migrates, waits for the health check and
 * may roll all of it back; past this its unit is taken for gone.
 */
export const PENDING_LIMIT_MS = 3 * 60 * 60_000

/** The directory of the plans and results, outside the checkout a deploy moves. */
export const stateDir = (env: NodeJS.ProcessEnv) =>
  env.FACTORY_SELF_DEPLOY_DIR?.trim() ||
  join(homedir(), '.local', 'state', 'aifactory', 'self-deploy')

export const planPath = (dir: string, attemptId: number) => join(dir, `attempt-${attemptId}.json`)
export const resultPath = (dir: string, attemptId: number) =>
  join(dir, `attempt-${attemptId}.result.json`)

export const DEPLOY_RESULT = z.object({
  outcome: z.enum(['deployed', 'rolled_back', 'failed', 'blocked']),
  drain: z.string().optional(),
  reason: z.string(),
  commitAfter: z.string().nullable(),
  migrated: z.boolean(),
  backup: z.string().nullable(),
})
export type DeployResult = z.infer<typeof DEPLOY_RESULT>

export type ResultRead =
  { kind: 'result'; result: DeployResult } | { kind: 'missing' } | { kind: 'error'; error: string }

const code = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined

/**
 * Reads a result. Only a file that is not there is `missing`: any other failure to read it, or a file that does not
 * hold a result, is an `error`, so an attempt is never settled by a read that did not happen.
 */
export function readResult(
  path: string,
  read: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): ResultRead {
  let text: string
  try {
    text = read(path)
  } catch (error) {
    if (code(error) === 'ENOENT') return { kind: 'missing' }
    return { kind: 'error', error: error instanceof Error ? error.message : String(error) }
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    return { kind: 'error', error: `${path} is not JSON: ${String(error)}` }
  }
  const parsed = DEPLOY_RESULT.safeParse(json)
  if (!parsed.success) return { kind: 'error', error: `${path} does not hold a deploy result` }
  return { kind: 'result', result: parsed.data }
}

/** Writes a result whole or not at all: the cron never reads half of one. */
export function writeResult(path: string, result: DeployResult) {
  writeAtomic(path, result)
}

/** Keep this outside the checkout and the database that rollback may restore. */
export function writeDrain(path: string, reason: string) {
  writeAtomic(path + '.drain', reason)
}
export function readDrain(path: string): string | undefined {
  try {
    return z
      .string()
      .min(1)
      .parse(JSON.parse(readFileSync(path + '.drain', 'utf8')))
  } catch (error) {
    if (code(error) === 'ENOENT') return
    throw error
  }
}
/**
 * The drain an attempt recorded: the one its result carries, else its sidecar. A sidecar that cannot be read is an
 * `error` beside the settlement, never a reason to keep the attempt pending: the result or the gone unit settles it.
 */
export function drainEvidence(
  read: ResultRead,
  path: string,
  sidecar: (path: string) => string | undefined = readDrain,
): { drain?: string; error?: string } {
  if (read.kind === 'result' && read.result.drain) return { drain: read.result.drain }
  try {
    return { drain: sidecar(path) }
  } catch (error) {
    return { error: `the drain record ${path}.drain could not be read: ${String(error)}` }
  }
}
function writeAtomic(path: string, result: DeployResult | string) {
  const partial = `${path}.partial`
  writeFileSync(partial, JSON.stringify(result) + '\n', { mode: 0o600 })
  renameSync(partial, path)
}

export type Settlement =
  { action: 'keep'; error?: string } | { action: 'settle'; result: DeployResult }

/**
 * What becomes of an attempt still `deploying`. A result settles it. A result that could not be read keeps it
 * pending whatever its age: the file may be there, and a later pass reads it. A missing result keeps it pending
 * until the attempt is older than `PENDING_LIMIT_MS` and its unit is known to have stopped (`unitActive` false):
 * then it fails. A unit still running, or one whose state could not be read, keeps it pending, so no task starts
 * while a deploy may still restart production.
 */
export function settlePending(
  read: ResultRead,
  startedAt: Date,
  now: Date,
  unitActive: boolean | null,
): Settlement {
  if (read.kind === 'result') return { action: 'settle', result: read.result }
  if (read.kind === 'error') return { action: 'keep', error: read.error }
  const expired = now.getTime() - startedAt.getTime() > PENDING_LIMIT_MS
  if (!expired || unitActive !== false) return { action: 'keep' }
  return {
    action: 'settle',
    result: {
      outcome: 'failed',
      reason: 'the deploy wrote no result and its unit is gone',
      commitAfter: null,
      migrated: false,
      backup: null,
    },
  }
}
