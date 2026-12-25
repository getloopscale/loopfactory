import { and, eq, sql } from 'drizzle-orm'
import type { Adjustment, OverlayChange } from '../../shared/overlay'
import type { Database } from '../db'
import {
  configurationRevision as revisions,
  overlayAdjustment as adjustments,
  repository,
} from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { candidate } from '../evals/configuration-check'
import { ActionRefused } from '../panel/actions'
import { DEFAULT_CHECKS } from './evidence'
import { activeChanges, additionalChecks, proposalSchema, protectedChange } from './overlay'
import { sample } from './overlay-measure'
import { SETTINGS_LOCK } from './settings'
import { activeSkills, catalog, enableSkills, roleSelection } from './skill-catalog'

type Repo = typeof repository.$inferSelect
async function locked(db: Database, name: string) {
  const [repo] = await db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName})=lower(${name})`)
    .for('update')
  if (!repo) throw new ActionRefused('Unknown repository')
  return repo
}
async function refusal(db: Database, repo: Repo, c: OverlayChange) {
  if (c.kind === 'addCheck') {
    const checks = additionalChecks(
      repo.checks?.length ? repo.checks : DEFAULT_CHECKS,
      await activeChanges(db, repo.fullName),
    )
    if (
      ['install', 'changeset'].includes(c.name) ||
      checks.some((x) => x.name === c.name) ||
      repo.integrationChecks?.some((x) => x.name === c.name)
    )
      return 'Cannot replace an existing or reserved check.'
    if (
      !repo.checksProvenSha ||
      !repo.checksProven.some(
        (x) => x.status === 'passed' && x.name === c.name && x.command === c.command,
      )
    )
      return 'Only a check proven on this repository can be added.'
  }
  if (c.kind === 'enableSkill') {
    const config = enableSkills(await activeSkills(db, repo.fullName), repo.fullName, [c])
    const { chosen, duplicates } = roleSelection(config, repo.fullName, c.role, catalog(config))
    if (duplicates.size || !chosen.some((s) => s.id === c.id && !s.hooks))
      return 'Unavailable or conflicting skill.'
  }
  return protectedChange(c)
}
async function measuring(db: Database, id: number) {
  const [found] = await db
    .select({ id: adjustments.id })
    .from(adjustments)
    .where(and(eq(adjustments.repositoryId, id), eq(adjustments.state, 'applied')))
  return !!found
}
async function application(db: Database, repo: Repo) {
  const appliedAt = new Date()
  return {
    state: 'applied' as const,
    appliedAt,
    before: await sample(db, repo.fullName, appliedAt, false),
  }
}

export async function proposeAdjustment(
  db: Database,
  input: unknown,
  actor: Pick<Adjustment, 'proposer' | 'identity'>,
  enqueue?: (id: number) => Promise<unknown>,
  own?: string,
) {
  const { repository: name, ...proposal } = proposalSchema.parse(input)
  return db.transaction(async (tx) => {
    const repo = await locked(tx, name)
    const reason = await refusal(tx, repo, proposal.change)
    const gated =
      isFactoryRepository(repo.fullName, own) &&
      ['instruction', 'enableSkill'].includes(proposal.change.kind)
    const auto = !reason && !gated && proposal.mode === 'auto' && !(await measuring(tx, repo.id))
    let revisionId: number | undefined
    if (gated && !reason) {
      if (!enqueue) throw new ActionRefused('An evaluation job is required.')
      const [revision] = await tx
        .insert(revisions)
        .values({ repositoryId: repo.id, section: 'overlay', state: 'pending', value: {} })
        .returning()
      revisionId = revision.id
      await enqueue(revisionId)
    }
    const [row] = await tx
      .insert(adjustments)
      .values({
        ...proposal,
        proposer: actor.proposer,
        identity: actor.identity,
        repositoryId: repo.id,
        revisionId,
        ...(reason
          ? { state: 'refused' as const, reason, decidedAt: new Date() }
          : auto
            ? await application(tx, repo)
            : { state: 'proposed' as const }),
      })
      .returning()
    return row
  })
}

/** Only the owner route calls this. Recheck both the policy and measured inputs at application. */
export async function ownerDecision(
  db: Database,
  name: string,
  id: number,
  action: 'apply' | 'undo',
) {
  return db.transaction(async (tx) => {
    if (action === 'apply') {
      await tx.execute(sql`select pg_advisory_xact_lock(${SETTINGS_LOCK})`)
      await tx.execute(sql`lock table repository in share mode`)
    }
    const repo = await locked(tx, name)
    const where = and(eq(adjustments.repositoryId, repo.id), eq(adjustments.id, id))
    const [row] = await tx.select().from(adjustments).where(where).for('update')
    if (!row) throw new ActionRefused('Unknown adjustment')
    if (action === 'undo') {
      if (row.state !== 'applied' && row.state !== 'kept')
        throw new ActionRefused('Adjustment is not active.')
      await tx
        .update(adjustments)
        .set({ state: 'undone', decidedAt: new Date(), reason: 'Undone by owner.' })
        .where(where)
      return
    }
    if (row.state !== 'proposed' || (await measuring(tx, repo.id)))
      throw new ActionRefused('Only one adjustment may be measured at a time.')
    const reason = await refusal(tx, repo, row.change)
    if (reason) {
      await tx
        .update(adjustments)
        .set({ state: 'refused', reason, decidedAt: new Date() })
        .where(where)
      return
    }
    if (
      !row.revisionId &&
      isFactoryRepository(repo.fullName) &&
      ['instruction', 'enableSkill'].includes(row.change.kind)
    )
      throw new ActionRefused('Factory agent configuration requires evaluation.')
    if (row.revisionId) {
      if (!row.evaluated || (await candidate(tx, row.revisionId)).digest !== row.evaluated)
        throw new ActionRefused(
          'A successful pnpm evals:check for this exact proposal is required.',
        )
      await tx.update(revisions).set({ state: 'previous' }).where(eq(revisions.id, row.revisionId))
    }
    await tx
      .update(adjustments)
      .set(await application(tx, repo))
      .where(where)
  })
}
