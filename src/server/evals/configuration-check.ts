import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { and, eq, inArray, max, sql } from 'drizzle-orm'
import type { Instructions } from '../../shared/repository-configuration'
import type { Database } from '../db'
import {
  overlayAdjustment,
  agentSettingChange,
  configurationRevision as revisions,
  repository,
} from '../db/schema'

import { recordManualInstructions, supplement } from '../factory/role-instructions'
import { EFFORT_ENV, MODEL_ENV, engineModels } from '../factory/engine-models'
import { loadRepoConfig, type RepoConfig } from '../factory/repo-config'
import { effectiveEnv, effectiveOf, ROLE_ENV, SETTINGS_LOCK } from '../factory/settings'
import type { EvalCase } from './cases'
import { fingerprint } from './check-receipt'

/** Keep credentials in memory only. All cases use the same environment and repository choices. */
export async function evaluationInputs(db: Database, cases: EvalCase[], target?: string) {
  const env = await effectiveEnv(db)
  const configs = new Map<string, RepoConfig>()
  const names = new Set(cases.map((c) => c.repository))
  if (target) names.add(target)
  for (const name of names) configs.set(name, await loadRepoConfig(db, name))
  return { env, configs, target }
}
export type EvaluationInputs = Awaited<ReturnType<typeof evaluationInputs>>

// Keep the historical task and checkout, but exercise the target repository's agent settings.
export function evaluationConfig(inputs: EvaluationInputs, repository: string) {
  return inputs.configs.get(inputs.target ?? repository)!
}

const pending = (id: number) =>
  and(
    eq(revisions.id, id),
    inArray(revisions.section, ['instructions', 'overlay']),
    eq(revisions.state, 'pending'),
  )

export async function candidate(db: Database, id: number, forApproval = false) {
  const where = forApproval
    ? and(eq(revisions.id, id), eq(revisions.section, 'overlay'), eq(revisions.state, 'previous'))
    : pending(id)
  const [row] = await db.select().from(revisions).where(where)
  if (!row) throw new Error('Instruction revision is no longer pending')
  const [target] = await db
    .select({ name: repository.fullName })
    .from(repository)
    .where(eq(repository.id, row.repositoryId))
  const cases = readFileSync('evals/cases.json', 'utf8')
  const baseline = readFileSync('evals/baseline.json', 'utf8')
  const quick = (JSON.parse(cases) as EvalCase[]).filter((c) => c.quick)
  const inputs = await evaluationInputs(db, quick, target.name)
  const instructions =
    row.section === 'overlay'
      ? (row.value as Instructions)
      : supplement(
          row.value as Instructions,
          inputs.configs.get(target.name)?.overlay?.instructions,
        )
  const [{ generation }] = await db
    .select({ generation: max(agentSettingChange.id) })
    .from(agentSettingChange)
  // Include tagged overrides as well as defaults: a case label can select a different engine.
  const keys = Object.values(ROLE_ENV).concat(Object.values(MODEL_ENV), Object.values(EFFORT_ENV))
  const revision = createHash('sha256')
    .update(
      JSON.stringify({
        id,
        repositoryId: row.repositoryId,
        instructions,
        generation,
        roles: effectiveOf(inputs.env),
        options: keys.map((k) => [k, inputs.env[k]]),
        models: engineModels(inputs.env),
        repositories: [...inputs.configs].map(([name, c]) => [
          name,
          c.harness,
          c.reviewer,
          c.runLimitMs,
          c.overlay,
          c.instructions,
        ]),
      }),
    )
    .digest('hex')
  const digest = fingerprint({ root: process.cwd(), setup: { revision }, cases, baseline })
  inputs.configs.set(target.name, { ...evaluationConfig(inputs, target.name), instructions })
  return { instructions, digest, inputs, quick, baseline }
}

/** Written only by the check after a complete measured pass. The job also requires a successful exit. */
export async function measured(db: Database, id: number, fingerprint: string) {
  await db.update(revisions).set({ fingerprint }).where(pending(id))
}

export async function finishCheck(
  db: Database,
  id: number,
  expected: string | false,
  signal?: AbortSignal,
) {
  return db.transaction(async (tx) => {
    if (expected) {
      // Match saveChosen's lock, and keep fixture choices (including absent rows) stable until commit.
      await tx.execute(sql`select pg_advisory_xact_lock(${SETTINGS_LOCK})`)
      await tx.execute(sql`lock table repository in share mode`)
    }
    const [found] = await tx.select().from(revisions).where(pending(id))
    if (!found) return false
    await tx
      .select({ id: repository.id })
      .from(repository)
      .where(eq(repository.id, found.repositoryId))
      .for('update')
    const [row] = await tx.select().from(revisions).where(pending(id)).for('update')
    if (!row) return false
    if (
      !expected ||
      row.fingerprint !== expected ||
      row.fingerprint !== (await candidate(tx, id)).digest ||
      signal?.aborted
    ) {
      if (row.section === 'overlay')
        await tx
          .update(overlayAdjustment)
          .set({
            state: 'refused',
            outcome: 'Evaluation failed or became stale.',
            decidedAt: new Date(),
          })
          .where(and(eq(overlayAdjustment.revisionId, id), eq(overlayAdjustment.state, 'proposed')))
      await tx.update(revisions).set({ state: 'failed' }).where(pending(id))
      return false
    }
    if (row.section === 'overlay') {
      // Archive the evaluated revision atomically with the receipt. Redelivery only handles pending work.
      await tx.update(revisions).set({ state: 'previous' }).where(pending(id))
      await tx
        .update(overlayAdjustment)
        .set({ evaluatedAt: new Date() })
        .where(and(eq(overlayAdjustment.revisionId, id), eq(overlayAdjustment.state, 'proposed')))
      signal?.throwIfAborted()
      return true
    }
    const [prior] = await tx
      .update(revisions)
      .set({ state: 'previous' })
      .where(
        and(
          eq(revisions.repositoryId, row.repositoryId),
          eq(revisions.section, 'instructions'),
          eq(revisions.state, 'active'),
        ),
      )
      .returning()
    await recordManualInstructions(tx, row, prior)
    await tx.update(revisions).set({ state: 'active' }).where(pending(id))
    signal?.throwIfAborted()
    return true
  })
}

export async function evaluateConfiguration(
  db: Database,
  id: number,
  run = runCheck,
  signal?: AbortSignal,
) {
  try {
    const { digest } = await candidate(db, id)
    signal?.throwIfAborted()
    await run(id, digest, signal)
    return await finishCheck(db, id, digest, signal)
  } catch (error) {
    // Child output can contain provider data. Report the failure class without logging command output.
    console.warn(
      JSON.stringify({
        event: 'configuration_check_failed',
        id,
        reason: signal?.aborted ? 'interrupted' : error instanceof Error ? error.name : 'unknown',
      }),
    )
    return finishCheck(db, id, false)
  }
}

async function runCheck(id: number, digest: string, signal?: AbortSignal) {
  await promisify(execFile)('pnpm', ['evals:check'], {
    env: { ...process.env, EVALS_REVISION: String(id), EVALS_DIGEST: digest },
    signal,
    timeout: 4.25 * 60 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
  })
}
