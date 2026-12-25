import { and, eq, inArray, sql } from 'drizzle-orm'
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
import { DEFAULT_CHECKS } from '../factory/evidence'
import { SETTINGS_LOCK } from '../factory/settings'
import { activeSkills, catalog, roleSelection, withSkillEnables } from '../factory/skill-catalog'
import { ActionRefused } from '../panel/actions'
import { activeChanges, checksFor, limits } from './effective'
import { sample } from './measure-store'
import { parseProposal, refusal } from './policy'

type Repo = typeof repository.$inferSelect
async function lock(db: Database, name: string) {
  const [repo] = await db
    .select()
    .from(repository)
    .where(eq(repository.fullName, name))
    .for('update')
  if (!repo) throw new ActionRefused('Unknown repository')
  return repo
}

async function validateEvidence(db: Database, name: string, refs: Adjustment['evidence']) {
  const mine = eq(task.repository, name)
  const tasks = await db
    .select({ id: task.id })
    .from(task)
    .where(and(mine, inArray(task.id, refs.tasks)))
  const findings = await db
    .select({ id: finding.id })
    .from(finding)
    .innerJoin(task, eq(finding.taskId, task.id))
    .where(and(mine, inArray(finding.id, refs.findings)))
  if (tasks.length !== refs.tasks.length || findings.length !== refs.findings.length)
    throw new ActionRefused('Evidence must refer to distinct tasks or findings in this repository')
}

async function problem(db: Database, repo: Repo, change: Change) {
  const changes = await activeChanges(db, repo.id)
  if (change.kind === 'addCheck') {
    const existing = checksFor(repo.checks?.length ? repo.checks : DEFAULT_CHECKS, changes)
    if (
      ['changeset', 'install'].includes(change.name) ||
      existing.some((c) => c.name === change.name)
    )
      return 'Check name is reserved or already used'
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
      return 'Only an exact proven check can be added'
  }
  if (change.kind === 'enableSkill') {
    if (isFactoryRepository(repo.fullName))
      return 'Use the evaluated skill configuration for factory skills'
    const skills = withSkillEnables(await activeSkills(db, repo.fullName), repo.fullName, [
      ...changes,
      change,
    ])
    const selection = roleSelection(skills, repo.fullName, change.role, catalog(skills))
    if (selection.duplicates.size || !selection.chosen.some((s) => s.id === change.id && !s.hooks))
      return 'Skill unavailable, conflicting or requires hooks'
  }
  const { minutes, usd } = limits(repo, changes)
  if (change.kind === 'runLimit' && change.minutes > (minutes ?? 90))
    return 'Cannot increase run limit'
  if (change.kind === 'costLimit' && usd !== null && change.usd > usd)
    return 'Cannot increase cost limit'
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
  const appliedAt = new Date()
  return {
    state: 'applied' as const,
    appliedAt,
    before: await sample(db, repo.fullName, appliedAt, true),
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
) {
  const proposal = parseProposal(input)
  return db.transaction(async (tx) => {
    const repo = await lock(tx, name)
    await validateEvidence(tx, name, proposal.evidence)
    const reason = await problem(tx, repo, proposal.change)
    const gated = !reason && proposal.change.kind === 'instruction' && isFactoryRepository(name)
    let revisionId: number | undefined
    if (gated) {
      if (!enqueue) throw new ActionRefused('An evaluation job is required')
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
) {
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
    if (!row) throw new ActionRefused('Unknown adjustment')
    const save = async (patch: Partial<typeof adjustments.$inferInsert>) =>
      (await tx.update(adjustments).set(patch).where(eq(adjustments.id, id)).returning())[0]
    if (action === 'undo') {
      if (row.state === 'undone') return row
      if (row.state !== 'applied' && row.state !== 'kept')
        throw new ActionRefused('Adjustment is not active')
      return save({ state: 'undone', reason: 'Undone by owner', decidedAt: new Date() })
    }
    if (row.state !== 'proposed' || (await measuring(tx, repo.id)))
      throw new ActionRefused('Only one proposed adjustment can enter measurement at a time')
    const reason = await problem(tx, repo, row.change)
    if (reason) return save({ state: 'refused', reason, decidedAt: new Date() })
    if (row.change.kind === 'instruction' && isFactoryRepository(name)) {
      const revisionId = row.revisionId
      if (!revisionId || !row.receipt)
        throw new ActionRefused('A successful pnpm evals:check is required')
      const [revision] = await tx.select().from(revisions).where(eq(revisions.id, revisionId))
      if (
        revision.state !== 'pending' ||
        revision.fingerprint !== row.receipt ||
        (await candidate(tx, revisionId)).digest !== row.receipt
      )
        throw new ActionRefused('Evaluation is stale. Propose again.')
      await tx.update(revisions).set({ state: 'superseded' }).where(eq(revisions.id, revisionId))
    }
    return save(await application(tx, repo))
  })
}
