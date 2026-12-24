import { isDeepStrictEqual as equal } from 'node:util'
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'

import { getPool, type Database } from '../db'
import {
  recoverIssue,
  requestMarker,
  refusedByGithub,
  CLAIM_WAIT_MS,
  type Recovery,
} from '../factory/request-marker'
import { businessRequest, overlayAdjustment, plan, planItem, repository } from '../db/schema'
import { ensureBranches, integrationBranch } from '../factory/branches'
import { safeArtifactPath } from '../factory/artifacts'
import { proofView, provenAfter, unprovenChecks } from '../factory/prove-checks'
import { DOMAIN, validBranch } from '../factory/repo-config'
import { NEEDS_APPROVAL } from '../factory/run-types'
import { riskPatternsProblem } from '../factory/risk'
import { loadKnowledgeConfig } from '../knowledge/store'
import type { AppRepos, GithubApp, ReachableRepository } from '../github/app'
import type { IssuesApi } from '../github/issues-api'
import type { GithubApi } from '../github/pulls'
import type {
  DoctorReport,
  PlanItemView,
  PlanView,
  RepositoriesView,
  RepositorySaved,
  RepositoryView,
} from '../../shared/panel'

import { leadTimeLimitsProblem } from '../../shared/lead-time'
import { MAX_RUN_MINUTES, MIN_RUN_MINUTES } from '../../shared/panel'
import { ActionRefused } from './actions'

/** The label that asks the factory to take an issue. */
export const FACTORY_LABEL = 'factory'
/** The label as the factory creates it where it is missing. */
export const FACTORY_LABEL_SPEC = {
  name: FACTORY_LABEL,
  color: '5319e7',
  description: 'The factory builds this issue',
}

const APPROVAL_LABEL_SPEC = {
  name: NEEDS_APPROVAL,
  color: 'fbca04',
  description: 'Wait for owner approval before merging the pull request',
}

export type WorkDeps = {
  recovery?: Recovery
  db: Database
  github: GithubApp & AppRepos
  issues: IssuesApi
  /** What it takes to make sure a repository has its integration and pre-release branches. */
  api: Pick<GithubApi, 'defaultBranch' | 'branchHead' | 'createBranch'>
  /** Examines a repository the factory knows: the doctor, which runs when one is enabled. */
  diagnose: (fullName: string) => Promise<DoctorReport>
  /** Where GitHub lets the owner pick the repositories the App reaches. */
  installUrl?: string
  /** The agents the owner may pick for a repository. */
  agents: string[]
  /** Runs `work` in a transaction, with `plan-run` queued through that transaction. */
  inTransaction: <T>(
    work: (tx: Database, enqueuePlan: (planId: number) => Promise<void>) => Promise<T>,
  ) => Promise<T>
}

const iso = (date: Date) => date.toISOString()

/* ------------------------------------------------------------------ repositories */

export type RepositoryPatch = {
  enabled?: boolean
  /** `null` clears the owner's checks, so the default (`npm test`) applies. */
  checks?: { name: string; command: string; artifacts?: string[] }[] | null
  /** The checks run on the merge of the work with the integration branch; empty clears them. */
  integrationChecks?: { name: string; command: string; artifacts?: string[] }[]
  /** The commands that rewrite files before each round of checks; empty clears them. */
  fixes?: string[]
  /** Lines `high: <glob>` or `medium: <glob>` that mark risky paths; empty clears them, so the defaults apply. */
  riskPatterns?: string[]
  egress?: string[]
  /** `null` clears it, so the default branch applies. */
  baseBranch?: string | null
  /** `null` clears it, so the default branch is the release branch. */
  releaseBranch?: string | null
  /** The Linear team whose labelled items become this repository's tasks; `null` clears it. One repository per team. */
  linearTeamId?: string | null
  /** The label a Linear item carries to ask for work; `null` means `factory`. */
  linearLabel?: string | null
  askQuestions?: boolean
  reviewExternalPulls?: boolean
  harness?: string | null
  reviewer?: string | null
  releaseMode?: 'manual' | 'trial' | 'auto' | null
  /** How long a run may last, in minutes; `null` clears it, so the factory's default applies. */
  runLimitMinutes?: number | null
  /** The sandbox image: `browser` has a headless browser preinstalled. */
  sandboxImage?: 'default' | 'browser'
  /** From this many minutes of lead time a task is at risk; `null` clears it, so the default applies. */
  leadTimeAtRiskMinutes?: number | null
  /** From this many minutes of lead time a task is overdue; `null` clears it, so the default applies. */
  leadTimeOverdueMinutes?: number | null
}

const CHECK_NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/
const MAX_CHECKS = 8
const MAX_DOMAINS = 20
const MAX_ARTIFACT_PATHS = 10

/** A command the sandbox runs as the owner typed it: one line, not empty, at most 500 characters. */
function oneLineCommand(command: string): boolean {
  const trimmed = command.trim()
  return trimmed !== '' && trimmed.length <= 500 && !trimmed.includes('\n')
}

function checksProblem(checks: NonNullable<RepositoryPatch['checks']>): string | undefined {
  if (checks.length > MAX_CHECKS) return `at most ${MAX_CHECKS} checks`
  const names = new Set<string>()
  for (const check of checks) {
    if (!CHECK_NAME.test(check.name)) {
      return `"${check.name}" is not a check name: use lowercase letters, digits, - and _`
    }
    if (names.has(check.name)) return `two checks are named "${check.name}"`
    names.add(check.name)
    if (!oneLineCommand(check.command)) {
      return `the command of "${check.name}" must be one line of at most 500 characters`
    }
    const declared = check.artifacts ?? []
    if (declared.length > MAX_ARTIFACT_PATHS || !declared.every(safeArtifactPath)) {
      return `the artifact paths of "${check.name}" must be at most ${MAX_ARTIFACT_PATHS} paths inside the repository`
    }
  }
  return undefined
}

/** Fixes take the limits of checks: as many, and each command as long. */
function fixesProblem(fixes: string[]): string | undefined {
  if (fixes.length > MAX_CHECKS) return `at most ${MAX_CHECKS} fixes`
  if (!fixes.every(oneLineCommand)) return 'each fix must be one line of at most 500 characters'
  return undefined
}

/** Why a patch cannot be saved, or nothing when it can. The panel shows the message as it is. */
export function patchProblem(patch: RepositoryPatch, agents: string[]): string | undefined {
  const listed =
    (patch.checks ? checksProblem(patch.checks) : undefined) ??
    (patch.integrationChecks ? checksProblem(patch.integrationChecks) : undefined) ??
    (patch.fixes ? fixesProblem(patch.fixes) : undefined) ??
    (patch.riskPatterns ? riskPatternsProblem(patch.riskPatterns) : undefined)
  if (listed) return listed
  const minutes = patch.runLimitMinutes
  if (minutes != null && (minutes < MIN_RUN_MINUTES || minutes > MAX_RUN_MINUTES)) {
    return `a run may last from ${MIN_RUN_MINUTES} to ${MAX_RUN_MINUTES} minutes`
  }
  const leadTime = leadTimeLimitsProblem({
    atRiskMinutes: patch.leadTimeAtRiskMinutes ?? null,
    overdueMinutes: patch.leadTimeOverdueMinutes ?? null,
  })
  if (leadTime) return leadTime
  for (const name of [patch.baseBranch, patch.releaseBranch]) {
    if (name && !validBranch(name)) return `"${name}" is not a branch name`
  }
  if (patch.egress) {
    if (patch.egress.length > MAX_DOMAINS) return `at most ${MAX_DOMAINS} domains`
    for (const domain of patch.egress) {
      if (!DOMAIN.test(domain.toLowerCase())) return `"${domain}" is not a domain name`
    }
  }
  for (const [kind, name] of [
    ['agent', patch.harness],
    ['reviewer', patch.reviewer],
  ] as const) {
    if (name && !agents.includes(name)) {
      return `unknown ${kind} "${name}" (known: ${agents.join(', ')})`
    }
  }
  return undefined
}

async function reachable(deps: WorkDeps): Promise<ReachableRepository[] | Error> {
  try {
    return await deps.github.installationRepositories()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

/** The repositories the App reaches, merged with what the owner saved about each. */
export async function listRepositories(deps: WorkDeps): Promise<RepositoriesView> {
  const [found, saved, installations, owner] = await Promise.all([
    reachable(deps),
    deps.db.select().from(repository).orderBy(asc(repository.fullName)),
    deps.github.installations().catch(() => []),
    deps.github.owner().catch(() => null),
  ])
  const byName = new Map(saved.map((r) => [r.fullName.toLowerCase(), r]))
  const now = new Date()
  const view = (
    fullName: string,
    github: Pick<ReachableRepository, 'private' | 'defaultBranch'> | undefined,
  ): RepositoryView => {
    const row = byName.get(fullName.toLowerCase())
    return {
      fullName,
      private: github?.private ?? true,
      defaultBranch: github?.defaultBranch ?? '',
      reachable: github !== undefined,
      enabled: row?.enabled ?? false,
      checks: row?.checks ?? null,
      fixes: row?.overlay.fixes ?? row?.fixes ?? [],
      riskPatterns: row?.riskPatterns ?? [],
      egress: row?.egress ?? [],
      baseBranch: row?.baseBranch ?? null,
      releaseBranch: row?.releaseBranch ?? null,
      linearTeamId: row?.linearTeamId ?? null,
      linearLabel: row?.linearLabel ?? null,
      askQuestions: row?.askQuestions ?? true,
      reviewExternalPulls: row?.reviewExternalPulls ?? false,
      harness: row?.harness ?? null,
      reviewer: row?.reviewer ?? null,
      releaseMode: row?.releaseMode ?? null,
      runLimitMinutes: row?.overlay.runLimitMinutes ?? row?.runLimitMinutes ?? null,
      sandboxImage: row?.sandboxImage ?? 'default',
      leadTimeAtRiskMinutes: row?.leadTimeAtRiskMinutes ?? null,
      leadTimeOverdueMinutes: row?.leadTimeOverdueMinutes ?? null,
      checksProvenSha: row?.checksProvenSha ?? null,
      unprovenChecks: unprovenChecks(row?.checks ?? null, row?.checksProven ?? []),
      checksProof: proofView(row?.checksProof ?? null, now),
      integrationChecks: row?.integrationChecks ?? [],
      integrationChecksProvenSha: row?.integrationChecksProvenSha ?? null,
      unprovenIntegrationChecks: unprovenChecks(
        row?.integrationChecks ?? [],
        row?.integrationChecksProven ?? [],
      ),
      integrationChecksProof: proofView(row?.integrationChecksProof ?? null, now),
    }
  }
  const repositories =
    found instanceof Error
      ? saved.map((r) => view(r.fullName, undefined))
      : [
          ...found.map((r) => view(r.fullName, r)),
          ...saved
            .filter(
              (r) => !found.some((f) => f.fullName.toLowerCase() === r.fullName.toLowerCase()),
            )
            .map((r) => view(r.fullName, undefined)),
        ]
  return {
    repositories,
    agents: deps.agents,
    installUrl: deps.installUrl ?? null,
    installations: installations.map(({ account, selection, url }) => ({
      account,
      selection,
      url,
    })),
    owner,
    error: found instanceof Error ? found.message : null,
  }
}

/**
 * The knowledge repository is never a project of the factory. Its rules bind every agent and change only
 * through a pull request the owner merges; as a project, an issue there would have an agent rewrite them, and
 * the factory would merge that into its integration branch and, in auto mode, release it.
 */
async function refuseKnowledgeRepository(db: Database, fullName: string) {
  const knowledge = await loadKnowledgeConfig(db)
  if (knowledge?.repository.toLowerCase() === fullName.toLowerCase()) {
    throw new ActionRefused(
      `${fullName} is the knowledge base of the factory; its rules change only through a pull request the owner merges`,
    )
  }
}

type RepositoryRow = typeof repository.$inferSelect
type CheckList = NonNullable<RepositoryPatch['checks']>

const trimmed = (checks: CheckList) => checks.map((c) => ({ ...c, command: c.command.trim() }))

/**
 * The checks as a save leaves them, and which of them no proof ran. What the owner types is saved as it
 * is: a check left as it was keeps its proof, and one typed or changed is named as not proven.
 */
function savedChecks(patch: RepositoryPatch, existing: RepositoryRow | undefined) {
  if (patch.checks === undefined) {
    return {
      values: {},
      unprovenChecks: provenAfter(existing, existing?.checks ?? null).unprovenChecks,
    }
  }
  const checks = patch.checks ? trimmed(patch.checks) : null
  const { unprovenChecks, ...proven } = provenAfter(existing, checks)
  return { values: { checks, ...proven }, unprovenChecks }
}

/** The integration checks as a save leaves them, by the same rule as the checks. */
function savedIntegrationChecks(patch: RepositoryPatch, existing: RepositoryRow | undefined) {
  const saved = existing && {
    checksProven: existing.integrationChecksProven,
    checksProvenSha: existing.integrationChecksProvenSha,
  }
  const integrationChecks = patch.integrationChecks && trimmed(patch.integrationChecks)
  const after = provenAfter(saved, integrationChecks ?? existing?.integrationChecks ?? [])
  if (integrationChecks === undefined) return { values: {}, unproven: after.unprovenChecks }
  return {
    values: {
      integrationChecks,
      integrationChecksProven: after.checksProven,
      integrationChecksProvenSha: after.checksProvenSha,
    },
    unproven: after.unprovenChecks,
  }
}

async function canonicalName(
  deps: WorkDeps,
  fullName: string,
  existing: RepositoryRow | undefined,
  patch: RepositoryPatch,
): Promise<string> {
  if (existing && !patch.enabled) return existing.fullName
  const found = await reachable(deps)
  if (found instanceof Error) throw new ActionRefused(`GitHub could not be asked: ${found.message}`)
  const match = found.find((r) => r.fullName.toLowerCase() === fullName.toLowerCase())
  if (!match) {
    throw new ActionRefused(
      `${fullName} is not one of the repositories the GitHub App can reach: give the App access to it first`,
    )
  }
  return match.fullName
}

async function prepareBranches(
  deps: WorkDeps,
  canonical: string,
  existing: RepositoryRow | undefined,
  patch: RepositoryPatch,
) {
  if (!(patch.enabled ?? existing?.enabled ?? false)) return
  await refuseKnowledgeRepository(deps.db, canonical)
  const base = patch.baseBranch === undefined ? existing?.baseBranch : patch.baseBranch
  try {
    const { token } = await deps.github.installationToken(canonical)
    const release =
      patch.releaseBranch === undefined ? existing?.releaseBranch : patch.releaseBranch
    await ensureBranches(deps.api, canonical, token, {
      integration: integrationBranch({ baseBranch: base }),
      release,
    })
  } catch (error) {
    throw new ActionRefused(
      `${canonical} could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function refuseTakenLinearTeam(deps: WorkDeps, canonical: string, patch: RepositoryPatch) {
  const team = patch.linearTeamId?.trim()
  if (!team) return
  const [taken] = await deps.db
    .select({ fullName: repository.fullName })
    .from(repository)
    .where(
      and(
        eq(repository.linearTeamId, team),
        sql`lower(${repository.fullName}) <> lower(${canonical})`,
      ),
    )
  if (taken) {
    throw new ActionRefused(
      `that Linear team already feeds ${taken.fullName}: a team maps to one repository`,
    )
  }
}

const manualFields = ['checks', 'fixes', 'egress', 'runLimitMinutes'] as const
function manualSettings(row?: RepositoryRow) {
  return {
    checks: row?.checks ?? undefined,
    fixes: row?.overlay.fixes ?? row?.fixes ?? [],
    egress: row?.egress ?? [],
    runLimitMinutes: row?.overlay.runLimitMinutes ?? row?.runLimitMinutes ?? undefined,
  }
}

// Called under the repository lock for a direct save and its undo. Clear only overrides the
// owner actually changed. The settings form also sends unchanged effective values.
async function reconcileManual(db: Database, repo: RepositoryRow, patch: RepositoryPatch) {
  const current = manualSettings(repo)
  const fields = manualFields.filter(
    (key) => patch[key] !== undefined && !equal(patch[key] ?? undefined, current[key]),
  )
  const overlay = { ...repo.overlay }
  if (!fields.length) return overlay
  for (const key of fields) if (key === 'fixes' || key === 'runLimitMinutes') delete overlay[key]
  const rows = await db
    .select()
    .from(overlayAdjustment)
    .where(
      and(
        eq(overlayAdjustment.repositoryId, repo.id),
        sql`${overlayAdjustment.state} in ('proposed','applied','kept')`,
        sql`${overlayAdjustment.change}->'manual' is null and ${overlayAdjustment.change}->'manualInstructions' is null`,
      ),
    )
  for (const row of rows) {
    const proposed = row.state === 'proposed'
    const changed = Object.keys(row.next).filter(
      (key) =>
        !equal(row.previous[key as keyof typeof overlay], row.next[key as keyof typeof overlay]),
    )
    if (
      !fields.some(
        (key) =>
          (proposed || key === 'fixes' || key === 'runLimitMinutes') && changed.includes(key),
      )
    )
      continue
    const retained = changed.some(
      (key) => (key !== 'fixes' && key !== 'runLimitMinutes') || overlay[key] !== undefined,
    )
    await db
      .update(overlayAdjustment)
      .set({
        state: proposed ? 'refused' : retained ? 'kept' : 'undone',
        outcome: proposed
          ? 'The proposal is stale after an owner edit.'
          : retained
            ? 'Owner replaced part of this adjustment.'
            : 'Replaced by the owner.',
        decidedAt: new Date(),
      })
      .where(eq(overlayAdjustment.id, row.id))
  }
  return overlay
}

/** A direct edit has its own undo path and never grants specialists the owner's permissions. */
export async function undoManualSettings(
  db: Database,
  repo: RepositoryRow,
  row: typeof overlayAdjustment.$inferSelect,
) {
  const current = manualSettings(repo)
  const patch: RepositoryPatch = {}
  for (const key of manualFields) {
    if (equal(row.previous[key], row.next[key])) continue
    if (
      !equal(current[key], row.next[key]) ||
      ((key === 'fixes' || key === 'runLimitMinutes') && repo.overlay[key] !== undefined)
    )
      throw new ActionRefused('A later owner edit conflicts with undoing ' + key)
    Object.assign(patch, { [key]: row.previous[key] ?? null })
  }
  await db
    .update(repository)
    .set({
      ...patch,
      ...savedChecks(patch, repo).values,
      overlay: await reconcileManual(db, repo, patch),
      updatedAt: new Date(),
    })
    .where(eq(repository.id, repo.id))
}

/**
 * Saves what the owner set for a repository. A repository the App does not reach cannot be created or
 * enabled, so the list is also the limit of what the factory can be pointed at. Enabling one runs the
 * doctor on it and answers with the report: what it found is shown, and stops nothing.
 */
export async function saveRepository(
  deps: WorkDeps,
  fullName: string,
  patch: RepositoryPatch,
): Promise<RepositorySaved> {
  const problem = patchProblem(patch, deps.agents)
  if (problem) throw new ActionRefused(problem)

  const [existing] = await deps.db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName}) = lower(${fullName})`)
  const canonical = await canonicalName(deps, fullName, existing, patch)
  await prepareBranches(deps, canonical, existing, patch)
  await refuseTakenLinearTeam(deps, canonical, patch)
  const checks = savedChecks(patch, existing)
  const integration = savedIntegrationChecks(patch, existing)
  const values = {
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...checks.values,
    ...integration.values,
    ...(patch.fixes === undefined ? {} : { fixes: patch.fixes.map((f) => f.trim()) }),
    ...(patch.riskPatterns === undefined
      ? {}
      : { riskPatterns: patch.riskPatterns.map((p) => p.trim()) }),
    ...(patch.egress === undefined
      ? {}
      : { egress: [...new Set(patch.egress.map((d) => d.toLowerCase()))] }),
    ...(patch.baseBranch === undefined ? {} : { baseBranch: patch.baseBranch }),
    ...(patch.releaseBranch === undefined ? {} : { releaseBranch: patch.releaseBranch }),
    ...(patch.linearTeamId === undefined
      ? {}
      : { linearTeamId: patch.linearTeamId?.trim() || null }),
    ...(patch.linearLabel === undefined ? {} : { linearLabel: patch.linearLabel?.trim() || null }),
    ...(patch.askQuestions === undefined ? {} : { askQuestions: patch.askQuestions }),
    ...(patch.reviewExternalPulls === undefined
      ? {}
      : { reviewExternalPulls: patch.reviewExternalPulls }),
    ...(patch.harness === undefined ? {} : { harness: patch.harness }),
    ...(patch.reviewer === undefined ? {} : { reviewer: patch.reviewer }),
    ...(patch.releaseMode === undefined ? {} : { releaseMode: patch.releaseMode }),
    ...(patch.runLimitMinutes === undefined ? {} : { runLimitMinutes: patch.runLimitMinutes }),
    ...(patch.sandboxImage === undefined ? {} : { sandboxImage: patch.sandboxImage }),
    ...(patch.leadTimeAtRiskMinutes === undefined
      ? {}
      : { leadTimeAtRiskMinutes: patch.leadTimeAtRiskMinutes }),
    ...(patch.leadTimeOverdueMinutes === undefined
      ? {}
      : { leadTimeOverdueMinutes: patch.leadTimeOverdueMinutes }),
    updatedAt: new Date(),
  }
  await deps.db.transaction(async (tx) => {
    const [prior] = await tx
      .select()
      .from(repository)
      .where(eq(repository.fullName, canonical))
      .for('update')
    const overlay = prior ? await reconcileManual(tx, prior, values) : undefined
    // Do not copy an unchanged adjustment into the base settings when saving another field.
    const update = { ...values, overlay }
    if (overlay?.fixes !== undefined) delete update.fixes
    if (overlay?.runLimitMinutes !== undefined) delete update.runLimitMinutes
    const [updated] = await tx
      .insert(repository)
      .values({ fullName: canonical, ...values })
      .onConflictDoUpdate({ target: repository.fullName, set: update })
      .returning()
    const previous = manualSettings(prior)
    const next = manualSettings(updated)
    const fields = manualFields.filter((key) => !equal(previous[key], next[key]))
    if (!fields.length) return
    const now = new Date()
    await tx.insert(overlayAdjustment).values({
      repositoryId: updated.id,
      proposer: 'person',
      mode: 'auto',
      state: 'kept',
      reason: 'Owner edited repository settings.',
      evidence: { tasks: [], findings: [] },
      previous,
      next,
      change: { manual: Object.fromEntries(fields.map((key) => [key, next[key] ?? null])) },
      appliedAt: now,
      decidedAt: now,
      outcome: 'Saved directly by the owner.',
    })
  })
  const saved = {
    fullName: canonical,
    unprovenChecks: checks.unprovenChecks,
    unprovenIntegrationChecks: integration.unproven,
  }
  return patch.enabled ? { ...saved, doctor: await deps.diagnose(canonical) } : saved
}

/** The repository's row when it is enabled, or the reason the owner has to fix first. */
export async function enabledRepository(deps: Pick<WorkDeps, 'db'>, fullName: string) {
  const [row] = await deps.db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName}) = lower(${fullName})`)
  if (!row?.enabled) {
    throw new ActionRefused(`${fullName} is not enabled: enable it under Repositories first`)
  }
  return row
}

const FOOTER = (what: string) => `\n\n---\n_${what} from the aifactory panel._`

export async function readyFactoryLabel(
  deps: { issues: Pick<IssuesApi, 'ensureLabel'> },
  repo: string,
  token: string,
) {
  await deps.issues.ensureLabel(repo, token, FACTORY_LABEL_SPEC)
  await deps.issues.ensureLabel(repo, token, APPROVAL_LABEL_SPEC)
}

/* ------------------------------------------------------------------ one job */

export type NewJob = {
  repository: string
  title: string
  body: string
  /** Put the `factory` label on at once, which is what starts the work. */
  start: boolean
  needsApproval?: boolean
  harness?: string
  reviewer?: string
}

/** Opens one issue from the panel. The task comes from the issue's webhook, like any other. */
export async function createJob(deps: WorkDeps, job: NewJob) {
  const row = await enabledRepository(deps, job.repository)
  const problem = patchProblem({ harness: job.harness, reviewer: job.reviewer }, deps.agents)
  if (problem) throw new ActionRefused(problem)
  const title = job.title.trim()
  if (title === '' || title.length > 200)
    throw new ActionRefused('the title must be 1 to 200 characters')
  if (job.body.length > 10_000)
    throw new ActionRefused('the description is longer than 10,000 characters')

  const { token } = await deps.github.installationToken(row.fullName)
  if (job.start || job.needsApproval) await readyFactoryLabel(deps, row.fullName, token)
  const created = await deps.issues.createIssue(row.fullName, token, {
    title,
    body: `${job.body.trim()}${FOOTER('Opened')}`,
    labels: [
      ...(job.start ? [FACTORY_LABEL] : []),
      ...(job.needsApproval ? [NEEDS_APPROVAL] : []),
      ...(job.harness ? [`harness:${job.harness}`] : []),
      ...(job.reviewer ? [`reviewer:${job.reviewer}`] : []),
    ],
  })
  return { repository: row.fullName, ...created, started: job.start }
}

/* ------------------------------------------------------------------ plans */

const GOAL_MIN = 10
const GOAL_MAX = 4_000

/** Starts a plan: the row and the job that has an agent read the repository commit together. */
export async function createPlan(deps: WorkDeps, input: { repository: string; goal: string }) {
  const row = await enabledRepository(deps, input.repository)
  const goal = input.goal.trim()
  if (goal.length < GOAL_MIN)
    throw new ActionRefused(`describe the goal in at least ${GOAL_MIN} characters`)
  if (goal.length > GOAL_MAX)
    throw new ActionRefused(`the goal is longer than ${GOAL_MAX} characters`)
  return deps.inTransaction(async (tx, enqueuePlan) => {
    const [created] = await tx
      .insert(plan)
      .values({ repository: row.fullName, goal })
      .returning({ id: plan.id })
    await tx.insert(businessRequest).values({
      planId: created.id,
      submissionId: 'plan:' + created.id,
      repository: row.fullName,
      kind: 'feature',
      title: goal.split('\n')[0].slice(0, 200),
      digest: 'plan:' + created.id,
    })
    await enqueuePlan(created.id)
    return { planId: created.id }
  })
}

function itemView(i: typeof planItem.$inferSelect): PlanItemView {
  return {
    id: i.id,
    position: i.position,
    title: i.title,
    body: i.body,
    selected: i.selected,
    issueNumber: i.issueNumber,
    issueUrl: i.issueUrl,
    started: i.started,
  }
}

const planView = (
  p: typeof plan.$inferSelect,
  items: (typeof planItem.$inferSelect)[],
): PlanView => ({
  id: p.id,
  repository: p.repository,
  goal: p.goal,
  status: p.status,
  summary: p.summary,
  error: p.error,
  costUsd: p.costUsd,
  milestoneNumber: p.milestoneNumber,
  createdAt: iso(p.createdAt),
  items: items.map(itemView),
})

export async function listPlans(db: Database): Promise<PlanView[]> {
  const plans = await db.select().from(plan).orderBy(desc(plan.id)).limit(50)
  return plans.map((p) => planView(p, []))
}

export async function getPlan(db: Database, id: number): Promise<PlanView | undefined> {
  const [p] = await db.select().from(plan).where(eq(plan.id, id))
  if (!p) return undefined
  const items = await db
    .select()
    .from(planItem)
    .where(eq(planItem.planId, id))
    .orderBy(asc(planItem.position))
  return planView(p, items)
}

export type PlanItemEdit = { id?: number; title: string; body: string; selected: boolean }

/**
 * Saves the owner's edits to a plan that is ready: titles, bodies, which items are in, and their order.
 * An item that already became an issue stays as it is; the others are replaced by what was sent, so an
 * item left out is removed and one without an id is added.
 */
export async function savePlanItems(db: Database, planId: number, edits: PlanItemEdit[]) {
  return withPlanLock(planId, async () => {
    const [row] = await db.select().from(plan).where(eq(plan.id, planId))
    if (row?.confirmedAt) throw new ActionRefused('The steps have already been confirmed')
    const current = await getPlan(db, planId)
    if (!current) throw new ActionRefused('this plan does not exist')
    if (current.status !== 'ready' && current.status !== 'created') {
      throw new ActionRefused('a plan can be edited once the agent has finished it')
    }
    const known = new Set(current.items.map((item) => item.id))
    for (const edit of edits) {
      if (edit.id !== undefined && !known.delete(edit.id))
        throw new ActionRefused('The steps have changed. Review them again.')
      if (edit.title.trim() === '' || edit.title.length > 200) {
        throw new ActionRefused('each title must be 1 to 200 characters')
      }
      if (edit.body.length > 10_000)
        throw new ActionRefused('a description is longer than 10,000 characters')
    }
    await db.transaction(async (tx) => {
      const issued = new Set(current.items.filter((i) => i.issueNumber !== null).map((i) => i.id))
      const keep = new Set(edits.flatMap((e) => (e.id !== undefined ? [e.id] : [])))
      for (const item of current.items) {
        if (!issued.has(item.id) && !keep.has(item.id)) {
          await tx.delete(planItem).where(eq(planItem.id, item.id))
        }
      }
      for (const [position, edit] of edits.entries()) {
        if (edit.id !== undefined && issued.has(edit.id)) continue
        const values = {
          title: edit.title.trim(),
          body: edit.body.trim(),
          selected: edit.selected,
          position,
        }
        if (edit.id !== undefined) {
          await tx
            .update(planItem)
            .set(values)
            .where(and(eq(planItem.id, edit.id), eq(planItem.planId, planId)))
        } else {
          await tx.insert(planItem).values({ planId, ...values })
        }
      }
    })
  })
}

type FilingOptions =
  | { start: boolean; approved?: never }
  | { start: true; approved: Pick<PlanItemView, 'id' | 'title' | 'body'>[] }

/**
 * Turns the selected items into issues, gathered under one milestone. With `start` the `factory` label
 * goes on at creation, so the work begins at once; without it the issues wait and each is started
 * from the plan. An item that fails stops the run there: the ones already created keep their issue, and
 * the next call carries on with the rest.
 */
export async function createPlanIssues(deps: WorkDeps, planId: number, options: FilingOptions) {
  return withPlanLock(planId, () => createPlanIssuesLocked(deps, planId, options))
}

/** The advisory lock key of one plan's issue creation. */
export const planIssuesKey = (planId: number) => `plan-issues:${planId}`

/**
 * One issue creation per plan at a time, on any process: a blocking advisory lock on one pool connection, so a
 * second call waits, then reads the plan again and finds the items the first one turned into issues (#884).
 */
export async function withPlanLock<T>(planId: number, work: () => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  const key = planIssuesKey(planId)
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', [key])
    try {
      return await work()
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', [key])
    }
  } finally {
    client.release()
  }
}

async function createPlanIssuesLocked(deps: WorkDeps, planId: number, options: FilingOptions) {
  const current = await getPlan(deps.db, planId)
  if (!current) throw new ActionRefused('this plan does not exist')
  if (current.status !== 'ready' && current.status !== 'created') {
    throw new ActionRefused('the plan is not ready yet')
  }
  await enabledRepository(deps, current.repository)
  const todo = current.items.filter((i) => i.selected && i.issueNumber === null)
  if (todo.length === 0) throw new ActionRefused('no selected item is waiting to become an issue')

  // The draft may have changed in another tab since the requester last read it.
  const approved = options.approved
  if (
    approved &&
    (approved.length !== todo.length ||
      todo.some((item, index) => {
        const expected = approved[index]
        return (
          item.id !== expected.id || item.title !== expected.title || item.body !== expected.body
        )
      }))
  )
    throw new ActionRefused('The steps have changed. Review them again.')
  const [request] = await deps.db
    .select()
    .from(businessRequest)
    .where(eq(businessRequest.planId, planId))
  await deps.db
    .update(plan)
    .set({ confirmedAt: sql`coalesce(${plan.confirmedAt}, now())` })
    .where(eq(plan.id, planId))
  const { token } = await deps.github.installationToken(current.repository)
  if (options.start) await readyFactoryLabel(deps, current.repository, token)
  let milestone = current.milestoneNumber
  if (milestone === null) {
    milestone = await deps.issues.createMilestone(current.repository, token, {
      title: `Plan ${planId}: ${current.goal.replace(/\s+/g, ' ').slice(0, 60)}`,
      description: current.goal.slice(0, 1_000),
    })
    await deps.db.update(plan).set({ milestoneNumber: milestone }).where(eq(plan.id, planId))
  }

  const created: number[] = []
  let failure: string | undefined
  for (const item of todo) {
    try {
      const markerId = `${request?.submissionId ?? 'plan:' + planId}:${item.id}`
      const issue = await fileStep(deps, current.repository, token, item, markerId, () =>
        deps.issues.createIssue(current.repository, token, {
          title: item.title,
          body: `${item.body}${FOOTER(`Planned (plan ${planId})`)}\n${requestMarker(markerId)}`,
          labels: options.start ? [FACTORY_LABEL] : [],
          milestone,
        }),
      )
      if (!issue) continue
      // A Requests retry may recover a lost response from an earlier deferred filing.
      if (approved && issue.started === false) {
        await deps.issues.addLabels(current.repository, token, issue.number, [FACTORY_LABEL])
        issue.started = true
      }
      const [linked] = await deps.db
        .update(planItem)
        .set({
          issueNumber: issue.number,
          issueUrl: issue.url,
          started: sql`${planItem.started} or ${issue.started ?? options.start}`,
          filingAt: null,
        })
        .where(
          and(
            eq(planItem.id, item.id),
            sql`(${planItem.issueNumber} is null or ${planItem.issueNumber}=${issue.number})`,
          ),
        )
        .returning({ id: planItem.id })
      if (!linked) throw new ActionRefused('A different issue is already linked to this step')
      created.push(issue.number)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      break
    }
  }
  const after = await getPlan(deps.db, planId)
  const done = after!.items.filter((i) => i.selected).every((i) => i.issueNumber !== null)
  await deps.db
    .update(plan)
    .set({ status: done ? 'created' : 'ready', updatedAt: new Date() })
    .where(eq(plan.id, planId))
  return { created, failure: failure ?? null }
}

/** GitHub's label webhook creates the task, just as it does for a new job. */
export async function startIssue(deps: WorkDeps, repository: string, issueNumber: number) {
  const { fullName } = await enabledRepository(deps, repository)
  const { token } = await deps.github.installationToken(fullName)
  await readyFactoryLabel(deps, fullName, token)
  await deps.issues.addLabels(fullName, token, issueNumber, [FACTORY_LABEL])
  return fullName
}

/** Puts the `factory` label on an issue the plan created without starting it. */
export async function startPlanItem(deps: WorkDeps, planId: number, itemId: number) {
  const current = await getPlan(deps.db, planId)
  const item = current?.items.find((i) => i.id === itemId)
  if (!current || !item) throw new ActionRefused('this item does not exist')
  if (item.issueNumber === null) throw new ActionRefused('this item is not an issue yet')
  if (item.started) throw new ActionRefused('this issue was already started')
  await startIssue(deps, current.repository, item.issueNumber)
  await deps.db.update(planItem).set({ started: true }).where(eq(planItem.id, itemId))
}

/** An interrupted POST may have succeeded. Recover its issue before attempting another write. */
async function fileStep(
  deps: WorkDeps,
  repo: string,
  token: string,
  item: PlanItemView,
  markerId: string,
  create: () => Promise<{ number: number; url: string; started?: boolean }>,
) {
  const [row] = await deps.db.select().from(planItem).where(eq(planItem.id, item.id))
  if (row.issueNumber !== null) return
  if (row.filingAt) {
    const recovery = deps.recovery
    if (!recovery?.botUserId) throw new ActionRefused('Cannot verify which issue the App opened')
    const expiredBeforeRead = Date.now() - row.filingAt.getTime() >= CLAIM_WAIT_MS
    const seen = await recoverIssue(deps.db, recovery, repo, token, markerId, row.filingAt)
    if ('found' in seen)
      return {
        number: seen.found.number,
        started: seen.found.labels.includes(FACTORY_LABEL),
        url: `https://github.com/${repo}/issues/${seen.found.number}`,
      }
    if ('unsure' in seen) throw new ActionRefused(seen.unsure)
    if (!expiredBeforeRead)
      throw new ActionRefused('The previous issue creation is still unconfirmed')
  }
  // A delivery may have linked this step during the GitHub read.
  const [claimed] = await deps.db
    .update(planItem)
    .set({ filingAt: new Date() })
    .where(and(eq(planItem.id, item.id), isNull(planItem.issueNumber)))
    .returning({ id: planItem.id })
  if (!claimed) return
  try {
    return await create()
  } catch (error) {
    if (refusedByGithub(error))
      await deps.db.update(planItem).set({ filingAt: null }).where(eq(planItem.id, item.id))
    throw error
  }
}
