import { activeChanges, supplement } from '../factory/overlay'
import type { SkillConfig } from '../../shared/skills'
import { projectSkills, type SkillAccess } from '../factory/skill-source'
import { githubAppFromEnv } from '../factory/deps'
import { createGithubApi } from '../github/pulls'
import {
  enableSkills,
  activeSkills,
  measuredCheckout,
  readSkillConfig,
} from '../factory/skill-catalog'
import { activeConfiguration } from '../factory/role-instructions'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { and, eq, max, sql, inArray } from 'drizzle-orm'
import type { Instructions } from '../../shared/repository-configuration'
import type { Database } from '../db'
import {
  overlayAdjustment,
  agentSettingChange,
  configurationRevision as revisions,
  repository,
} from '../db/schema'

import { EFFORT_ENV, MODEL_ENV, engineModels } from '../factory/engine-models'
import { loadRepoConfig, type RepoConfig } from '../factory/repo-config'
import { effectiveEnv, effectiveOf, ROLE_ENV, SETTINGS_LOCK } from '../factory/settings'
import type { EvalCase } from './cases'
import { factoryCheckout, fingerprint } from './check-receipt'

/** Keep credentials in memory only. All cases use the same environment and repository choices. */
export async function evaluationInputs(db: Database, cases: EvalCase[], target?: string) {
  const env = await effectiveEnv(db)
  const configs = new Map<string, RepoConfig>()
  const skills = new Map<string, SkillConfig>()
  const names = new Set(cases.map((c) => c.repository))
  if (target) names.add(target)
  for (const name of names) {
    configs.set(name, await loadRepoConfig(db, name))
    skills.set(name, await activeSkills(db, name))
  }
  return { env, configs, skills }
}
export type EvaluationInputs = Awaited<ReturnType<typeof evaluationInputs>>

const pending = (id: number) =>
  and(
    eq(revisions.id, id),
    inArray(revisions.section, ['instructions', 'skills', 'overlay']),
    eq(revisions.state, 'pending'),
  )

export async function candidate(db: Database, id: number) {
  const [row] = await db.select().from(revisions).where(pending(id))
  if (!row) throw new Error('Configuration revision is no longer pending')
  const [target] = await db
    .select({ name: repository.fullName })
    .from(repository)
    .where(eq(repository.id, row.repositoryId))
  const [adjustment] =
    row.section === 'overlay'
      ? await db
          .select()
          .from(overlayAdjustment)
          .where(and(eq(overlayAdjustment.revisionId, id), eq(overlayAdjustment.state, 'proposed')))
      : []
  if (row.section === 'overlay' && !adjustment) throw new Error('Missing overlay proposal')
  const changes = adjustment ? [adjustment.change] : []
  const instructions =
    row.section === 'instructions'
      ? supplement(row.value as Instructions, await activeChanges(db, target.name))
      : supplement(await activeConfiguration(db, target.name, 'instructions'), changes)
  const skills =
    row.section === 'skills'
      ? enableSkills(
          readSkillConfig(row.value as SkillConfig),
          target.name,
          await activeChanges(db, target.name),
        )
      : enableSkills(await activeSkills(db, target.name), target.name, changes)
  const checkout =
    row.section === 'skills'
      ? skills.evaluationCheckout
      : factoryCheckout(process.cwd(), target.name)
  if (!checkout) throw new Error('Missing candidate checkout snapshot')
  const cases = readFileSync('evals/cases.json', 'utf8')
  const baseline = readFileSync('evals/baseline.json', 'utf8')
  const quick = (JSON.parse(cases) as EvalCase[]).filter((c) => c.quick)
  const inputs = await evaluationInputs(db, quick, target.name)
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
        skills,
        checkout,
        generation,
        roles: effectiveOf(inputs.env),
        options: keys.map((k) => [k, inputs.env[k]]),
        models: engineModels(inputs.env),
        repositories: [...inputs.configs].map(([name, c]) => [
          name,
          c.harness,
          c.reviewer,
          c.runLimitMs,
          c.costLimitUsd,
          c.adjustments,
        ]),
      }),
    )
    .digest('hex')
  const digest = fingerprint({ root: process.cwd(), setup: { revision }, cases, baseline })
  return { instructions, skills, checkout, target: target.name, digest, inputs, quick, baseline }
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
  access?: SkillAccess,
) {
  // Read the integration branch again after measurement, outside the database locks.
  // Selection also checks the files on every pass in case the branch moves after this read.
  let live:
    | {
        name: string
        baseBranch: string | null
        checkout: Awaited<ReturnType<typeof projectSkills>>
      }
    | undefined
  if (expected) {
    const [target] = await db
      .select({ name: repository.fullName, baseBranch: repository.baseBranch })
      .from(revisions)
      .innerJoin(repository, eq(repository.id, revisions.repositoryId))
      .where(and(pending(id), eq(revisions.section, 'skills')))
    if (target) {
      const checkout = await projectSkills(
        access ?? { github: githubAppFromEnv(), api: createGithubApi() },
        target,
      )
      live = { ...target, checkout }
    }
  }
  return db.transaction(async (tx) => {
    if (expected) {
      // Match saveChosen's lock, and keep fixture choices (including absent rows) stable until commit.
      await tx.execute(sql`select pg_advisory_xact_lock(${SETTINGS_LOCK})`)
      await tx.execute(sql`lock table repository in share mode`)
    }
    const [found] = await tx.select().from(revisions).where(pending(id))
    if (!found) return false
    const [locked] = await tx
      .select({ name: repository.fullName, baseBranch: repository.baseBranch })
      .from(repository)
      .where(eq(repository.id, found.repositoryId))
      .for('update')
    const [row] = await tx.select().from(revisions).where(pending(id)).for('update')
    if (!row) return false
    const skills = row.value as SkillConfig
    if (
      !expected ||
      (row.section === 'skills' &&
        (!live ||
          live.name !== locked.name ||
          live.baseBranch !== locked.baseBranch ||
          skills.evaluationCheckout?.length !== live.checkout.length ||
          measuredCheckout(skills, live.checkout).length !== live.checkout.length)) ||
      row.fingerprint !== expected ||
      row.fingerprint !== (await candidate(tx, id)).digest ||
      signal?.aborted
    ) {
      await tx.update(revisions).set({ state: 'failed' }).where(pending(id))
      return false
    }
    if (row.section === 'overlay') {
      // A successful child exit is separate from the child's measurement receipt.
      await tx
        .update(overlayAdjustment)
        .set({ evaluated: expected })
        .where(eq(overlayAdjustment.revisionId, id))
      signal?.throwIfAborted()
      return true
    }
    await tx
      .update(revisions)
      .set({ state: 'previous' })
      .where(
        and(
          eq(revisions.repositoryId, row.repositoryId),
          eq(revisions.section, row.section),
          eq(revisions.state, 'active'),
        ),
      )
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
  access?: SkillAccess,
) {
  try {
    const { digest } = await candidate(db, id)
    signal?.throwIfAborted()
    await run(id, digest, signal)
    return await finishCheck(db, id, digest, signal, access)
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
