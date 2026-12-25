import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { Adjustment, Change } from '../../shared/overlay'
import type { Database } from '../db'
import {
  configurationRevision as revisions,
  overlayAdjustment as adjustments,
  repository,
  task,
  finding,
} from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { candidate } from '../evals/configuration-check'
import { githubAppFromEnv } from '../factory/deps'
import { readRecipe, withRecipe, type Recipe } from '../factory/recipe'
import { DEFAULT_CHECKS, type CheckSpec } from '../factory/evidence'
import { SETTINGS_LOCK } from '../factory/settings'
import { activeSkills, catalog, roleSelection, withSkillEnables } from '../factory/skill-catalog'
import { ActionRefused } from '../panel/actions'
import { activeChanges, activeRows, reservedCheck, limits } from './effective'
import { sample } from './measure-store'
import { parseProposal, refusal } from './policy'

type Repo = typeof repository.$inferSelect
async function lock(db: Database, name: string) {
  const [repo] = await db
    .select()
    .from(repository)
    .where(eq(repository.fullName, name))
    .for('update')
  if (!repo) throw new ActionRefused('unknownRepository')
  return repo
}

async function validateEvidence(db: Database, name: string, refs: Adjustment['evidence']) {
  const mine = sql`lower(${task.repository}) = lower(${name})`
  const tasks = await db
    .select({ id: task.id })
    .from(task)
    .where(and(mine, inArray(task.id, refs.tasks)))
  // Queue and back-merge findings on the repository page have no task.
  const projectFinding = and(
    isNull(finding.taskId),
    or(
      and(eq(finding.subject, 'queue'), eq(finding.ref, name)),
      eq(finding.key, `stalled:back_merge:${name}`),
    ),
  )
  const findings = await db
    .select({ id: finding.id })
    .from(finding)
    .leftJoin(task, eq(finding.taskId, task.id))
    .where(and(or(mine, projectFinding), inArray(finding.id, refs.findings)))
  if (tasks.length !== refs.tasks.length || findings.length !== refs.findings.length)
    throw new ActionRefused('invalidEvidence')
}

type RecipeReader = (name: string) => Promise<Recipe | undefined>
const projectRecipe: RecipeReader = async (name) => {
  const { token } = await githubAppFromEnv().installationToken(name)
  return readRecipe(name, token)
}

// GitHub reads can retry. Never hold the repository or evaluation locks while waiting.
async function inheritedChecks(
  db: Database,
  name: string,
  target: Change | number,
  read: RecipeReader,
) {
  if (typeof target === 'number') {
    const [row] = await db
      .select({ change: adjustments.change })
      .from(adjustments)
      .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
      .where(
        and(
          eq(repository.fullName, name),
          eq(adjustments.id, target),
          eq(adjustments.state, 'proposed'),
        ),
      )
    if (!row) return
    target = row.change
  }
  if (target.kind !== 'addCheck') return
  const [repo] = await db
    .select({ checks: repository.checks })
    .from(repository)
    .where(eq(repository.fullName, name))
  if (!repo || repo.checks?.length) return
  return withRecipe({ egress: [] }, await read(name)).checks ?? DEFAULT_CHECKS
}

async function problem(db: Database, repo: Repo, change: Change, inherited?: CheckSpec[]) {
  const changes = await activeChanges(db, repo.id)
  if (change.kind === 'addCheck') {
    const base = repo.checks?.length ? repo.checks : inherited
    // The owner cleared explicit checks between the preflight and the lock.
    if (!base) throw new ActionRefused('busy')
    if (
      reservedCheck(base, change.name) ||
      changes.some((c) => c.kind === 'addCheck' && c.name === change.name)
    )
      return 'reserved'
    const proof = repo.checksProof
    const proven = [
      ...(repo.checksProvenSha ? repo.checksProven : []),
      ...(proof?.status === 'done' && proof.sha ? proof.results : []),
    ]
    if (
      !proven.some(
        (c) => c.status === 'passed' && c.name === change.name && c.command === change.command,
      )
    )
      return 'proof'
  }
  if (change.kind === 'enableSkill') {
    if (isFactoryRepository(repo.fullName)) return 'factorySkill'
    const skills = withSkillEnables(await activeSkills(db, repo.fullName), repo.fullName, [
      ...changes,
      change,
    ])
    const selection = roleSelection(skills, repo.fullName, change.role, catalog(skills))
    if (selection.duplicates.size || !selection.chosen.some((s) => s.id === change.id && !s.hooks))
      return 'skillUnavailable'
  }
  const { minutes, usd } = limits(repo, changes)
  if (change.kind === 'runLimit' && change.minutes > (minutes ?? 90)) return 'timeIncrease'
  if (change.kind === 'costLimit' && usd !== null && change.usd > usd) return 'costIncrease'
  return refusal(change)
}

async function measuring(db: Database, id: number) {
  const [current] = await db
    .select({ id: adjustments.id })
    .from(adjustments)
    .where(and(eq(adjustments.repositoryId, id), eq(adjustments.state, 'applied')))
  return !!current
}
async function application(db: Database, repo: Repo) {
  const active = await activeRows(db, repo.id)
  const ids = active.map((row) => row.id)
  // Even an older proposal applied in the same millisecond must sort last.
  const appliedAt = new Date(Math.max(Date.now(), (active.at(-1)?.appliedAt?.getTime() ?? 0) + 1))
  return {
    state: 'applied' as const,
    appliedAt,
    before: { ...(await sample(db, repo.fullName, ids, true)), adjustmentIds: ids },
    reason: null,
  }
}

/** The caller supplies the actor, never the proposal body. */
export async function propose(
  db: Database,
  name: string,
  proposer: Adjustment['proposer'],
  input: unknown,
  enqueue?: (id: number) => Promise<unknown>,
  recipe: RecipeReader = projectRecipe,
) {
  const proposal = parseProposal(input)
  const inherited = await inheritedChecks(db, name, proposal.change, recipe)
  return db.transaction(async (tx) => {
    const repo = await lock(tx, name)
    await validateEvidence(tx, name, proposal.evidence)
    const reason = await problem(tx, repo, proposal.change, inherited)
    const gated = !reason && proposal.change.kind === 'instruction' && isFactoryRepository(name)
    let revisionId: number | undefined
    if (gated) {
      if (!enqueue) throw new ActionRefused('evaluationJob')
      // An inert revision links the existing check job to the live composed candidate.
      const [revision] = await tx
        .insert(revisions)
        .values({ repositoryId: repo.id, section: 'overlay', state: 'pending', value: {} })
        .returning()
      revisionId = revision.id
    }
    const status = reason
      ? { state: 'refused' as const, reason, decidedAt: new Date() }
      : !gated && proposal.mode === 'auto' && !(await measuring(tx, repo.id))
        ? await application(tx, repo)
        : { state: 'proposed' as const }
    const [row] = await tx
      .insert(adjustments)
      .values({ ...proposal, repositoryId: repo.id, proposer, revisionId, ...status })
      .returning()
    if (revisionId) await enqueue!(revisionId)
    return row
  })
}

export async function ownerAction(
  db: Database,
  name: string,
  id: number,
  action: 'apply' | 'undo',
  recipe: RecipeReader = projectRecipe,
) {
  const inherited = action === 'apply' ? await inheritedChecks(db, name, id, recipe) : undefined
  return db.transaction(async (tx) => {
    if (action === 'apply' && isFactoryRepository(name)) {
      await tx.execute(sql`select pg_advisory_xact_lock(${SETTINGS_LOCK})`)
      await tx.execute(sql`lock table repository in share mode`)
    }
    const repo = await lock(tx, name)
    const [row] = await tx
      .select()
      .from(adjustments)
      .where(and(eq(adjustments.id, id), eq(adjustments.repositoryId, repo.id)))
    if (!row) throw new ActionRefused('unknownAdjustment')
    const save = async (patch: Partial<typeof adjustments.$inferInsert>) =>
      (await tx.update(adjustments).set(patch).where(eq(adjustments.id, id)).returning())[0]
    if (action === 'undo') {
      if (row.state === 'undone') return row
      if (row.state !== 'applied' && row.state !== 'kept') throw new ActionRefused('inactive')
      return save({ state: 'undone', reason: 'ownerUndo', decidedAt: new Date() })
    }
    if (row.state !== 'proposed' || (await measuring(tx, repo.id))) throw new ActionRefused('busy')
    const reason = await problem(tx, repo, row.change, inherited)
    if (reason) return save({ state: 'refused', reason, decidedAt: new Date() })
    if (row.change.kind === 'instruction' && isFactoryRepository(name)) {
      const revisionId = row.revisionId
      if (!revisionId || !row.receipt) throw new ActionRefused('evaluationRequired')
      const [revision] = await tx.select().from(revisions).where(eq(revisions.id, revisionId))
      if (
        revision.state !== 'pending' ||
        revision.fingerprint !== row.receipt ||
        (await candidate(tx, revisionId)).digest !== row.receipt
      )
        throw new ActionRefused('stale')
      await tx.update(revisions).set({ state: 'superseded' }).where(eq(revisions.id, revisionId))
    }
    return save(await application(tx, repo))
  })
}
