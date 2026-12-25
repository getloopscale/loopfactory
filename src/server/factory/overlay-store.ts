import { githubAppFromEnv } from './deps'
import { readRecipe, resolveRecipe, type Recipe } from './recipe'
import { savedName } from '../panel/recipe'
import { and, eq, sql } from 'drizzle-orm'
import type { Proposal } from '../../shared/repository-overlay'
import type { Database } from '../db'
import { overlayAdjustment as adjustments, repository, configurationRevision } from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { candidate } from '../evals/configuration-check'
import { MIN_BASELINE, sample } from '../metrics/overlay-measure'
import { ActionRefused } from '../panel/actions'
import { proposalSchema, refusalReason, requiredCheckReceipt } from './overlay'
import { loadRepoConfig } from './repo-config'
import { SETTINGS_LOCK } from './settings'

export type RecipeReader = (name: string) => Promise<Recipe | undefined>
export const projectRecipe: RecipeReader = async (name) => {
  const { token } = await githubAppFromEnv().installationToken(name)
  return readRecipe(name, token)
}

type Repo = typeof repository.$inferSelect
async function lock(db: Database, name: string) {
  const [repo] = await db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName})=lower(${name})`)
    .for('update')
  if (!repo) throw new ActionRefused('Unknown repository')
  return repo
}

async function measuring(db: Database, repo: Repo) {
  const [current] = await db
    .select({ id: adjustments.id })
    .from(adjustments)
    .where(and(eq(adjustments.repositoryId, repo.id), eq(adjustments.state, 'applied')))
  return !!current
}

async function activate(db: Database, repo: Repo, id: number, checkReceipt?: string) {
  await db
    .update(adjustments)
    .set({ appliedAt: sql`clock_timestamp()` })
    .where(eq(adjustments.id, id))
  const before = await sample(db, repo.fullName, id, 'before')
  const [row] = await db
    .update(adjustments)
    .set({
      state: 'applied',
      receipt: checkReceipt,
      before,
      decision: before.tasks.length < MIN_BASELINE ? 'insufficient_baseline' : null,
    })
    .where(eq(adjustments.id, id))
    .returning()
  return row
}

/** The caller supplies the identity. Only the owner route can explicitly apply or undo. */
export async function proposeAdjustment(
  db: Database,
  name: string,
  input: Proposal,
  enqueue: (id: number) => Promise<unknown>,
  own?: string,
  fetchRecipe: RecipeReader = projectRecipe,
) {
  const { proposer, specialist, ...fields } = input
  const proposal: Proposal = {
    ...proposalSchema.parse(fields),
    proposer,
    ...(proposer === 'specialist' ? { specialist } : {}),
  }
  const recipe =
    proposal.change.kind === 'addCheck' ? await fetchRecipe(await savedName(db, name)) : undefined
  return db.transaction(async (tx) => {
    const repo = await lock(tx, name)
    const decision = refusalReason(
      resolveRecipe(await loadRepoConfig(tx, repo.fullName), recipe),
      proposal.change,
    )
    const gated =
      isFactoryRepository(repo.fullName, own) &&
      ['instruction', 'skill'].includes(proposal.change.kind)
    const [row] = await tx
      .insert(adjustments)
      .values({
        repositoryId: repo.id,
        proposal,
        state: decision ? 'refused' : 'proposed',
        decision,
        decidedAt: decision ? new Date() : null,
      })
      .returning()
    if (decision) return row
    if (gated) {
      // A distinct section keeps evaluation candidates out of manual revision history and restores.
      const [revision] = await tx
        .insert(configurationRevision)
        .values({ repositoryId: repo.id, section: 'overlay', state: 'pending', value: {} })
        .returning()
      await tx
        .update(adjustments)
        .set({ revisionId: revision.id })
        .where(eq(adjustments.id, row.id))
      await enqueue(revision.id)
      return { ...row, revisionId: revision.id }
    }
    if (proposal.mode === 'trial' || requiredCheckReceipt(proposal) || (await measuring(tx, repo)))
      return row
    return activate(tx, repo, row.id)
  })
}

export async function currentReceipt(db: Database, revisionId: number, receipt: string | null) {
  return !!receipt && receipt === (await candidate(db, revisionId)).digest
}

export async function decideAdjustment(
  db: Database,
  name: string,
  id: number,
  action: 'apply' | 'undo',
  fetchRecipe: RecipeReader = projectRecipe,
) {
  // Read remote state before taking any locks. The proposal is immutable and checked again under lock.
  let recipe: Recipe | undefined
  if (action === 'apply') {
    const [target] = await db
      .select({
        name: repository.fullName,
        proposal: adjustments.proposal,
        state: adjustments.state,
      })
      .from(adjustments)
      .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
      .where(and(eq(adjustments.id, id), sql`lower(${repository.fullName})=lower(${name})`))
    if (!target) throw new ActionRefused('Unknown adjustment')
    if (target.state !== 'proposed') throw new ActionRefused('Adjustment is no longer proposed')
    if (target.proposal.change.kind === 'addCheck') recipe = await fetchRecipe(target.name)
  }
  return db.transaction(async (tx) => {
    if (action === 'apply') {
      // Take the same locks, in the same order, as finishCheck before verifying a receipt.
      await tx.execute(sql`select pg_advisory_xact_lock(${SETTINGS_LOCK})`)
      await tx.execute(sql`lock table repository in share mode`)
    }
    const repo = await lock(tx, name)
    const [row] = await tx
      .select()
      .from(adjustments)
      .where(and(eq(adjustments.id, id), eq(adjustments.repositoryId, repo.id)))
    if (!row) throw new ActionRefused('Unknown adjustment')
    if (action === 'undo') {
      if (row.state === 'undone') return row
      if (row.state !== 'applied' && row.state !== 'kept')
        throw new ActionRefused('Adjustment is not active')
      const [updated] = await tx
        .update(adjustments)
        .set({
          state: 'undone',
          decision: [row.decision, 'owner_undo'].filter(Boolean).join(','),
          decidedAt: new Date(),
        })
        .where(eq(adjustments.id, id))
        .returning()
      return updated
    }
    if (row.state !== 'proposed') throw new ActionRefused('Adjustment is no longer proposed')
    if (await measuring(tx, repo)) throw new ActionRefused('Another adjustment is being measured')
    const reason = refusalReason(
      resolveRecipe(await loadRepoConfig(tx, name), recipe),
      row.proposal.change,
    )
    if (reason) {
      const [updated] = await tx
        .update(adjustments)
        .set({ state: 'refused', decision: reason, decidedAt: new Date() })
        .where(eq(adjustments.id, id))
        .returning()
      return updated
    }
    if (row.revisionId) {
      if (!(await currentReceipt(tx, row.revisionId, row.receipt)))
        throw new ActionRefused('A current successful pnpm evals:check is required')
      await tx
        .update(configurationRevision)
        .set({ state: 'previous' })
        .where(eq(configurationRevision.id, row.revisionId))
    }
    return activate(tx, repo, id, requiredCheckReceipt(row.proposal))
  })
}
