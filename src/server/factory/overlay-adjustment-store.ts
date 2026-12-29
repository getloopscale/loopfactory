import { and, eq } from 'drizzle-orm'

import type {
  AdjustmentEvidence,
  AdjustmentMode,
  AdjustmentProposer,
  AdjustmentState,
  Overlay,
} from '../../shared/overlay'
import type { Database } from '../db'
import {
  configurationRevision as revisions,
  overlayAdjustment as adjustments,
  repository,
} from '../db/schema'

import { readOverlay } from './overlay'
import {
  decideAdjustment,
  decideApply,
  parseChange,
  type AdjustmentFacts,
  type Decision,
} from './overlay-adjustment'

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

export type Proposal = {
  repository: string
  proposedBy: AdjustmentProposer
  /** What it changes, as proposed: parsed here, so a proposal from a specialist is never trusted as typed. */
  change: unknown
  reason: string
  evidence: AdjustmentEvidence
  mode: AdjustmentMode
}

export type Stored = {
  id: number
  state: AdjustmentState
  refusal?: string
  revisionId?: number
}

/**
 * Records a proposal as one `overlay_adjustment` row (#1729): refused with its reason, proposed, or (in `auto`, outside
 * the factory's own repository) applied, the overlay revision written in the same transaction as the row.
 */
export async function proposeAdjustment(
  db: Database,
  proposal: Proposal,
  own?: string,
): Promise<Stored> {
  const change = parseChange(proposal.change)
  if (!change) throw new Error('overlay: a proposal that is not an adjustment')
  if (!proposal.reason.trim()) throw new Error('overlay: an adjustment says why')
  return db.transaction(async (tx) => {
    const facts = await factsOf(tx, proposal.repository, own)
    const decision = decideAdjustment(change, proposal.mode, facts)
    const revisionId = await write(tx, facts.repositoryId, decision)
    const [row] = await tx
      .insert(adjustments)
      .values({
        repositoryId: facts.repositoryId,
        proposedBy: proposal.proposedBy,
        change,
        reason: proposal.reason.trim(),
        evidence: proposal.evidence,
        mode: proposal.mode,
        state: decision.state,
        ...refusalColumns(decision),
        revisionId,
      })
      .returning({ id: adjustments.id })
    return stored(row.id, decision, revisionId)
  })
}

/**
 * Applies a proposed adjustment: checked against the rules once more, then the overlay and the row's state change in
 * one transaction. On the factory's own repository only a person (the owner) applies one, after `pnpm evals:check`.
 */
export async function applyAdjustment(
  db: Database,
  id: number,
  by: AdjustmentProposer,
  own?: string,
): Promise<Stored> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        state: adjustments.state,
        change: adjustments.change,
        fullName: repository.fullName,
      })
      .from(adjustments)
      .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
      .where(eq(adjustments.id, id))
      .for('update')
    if (!row) throw new Error(`overlay: no adjustment ${id}`)
    if (row.state !== 'proposed')
      throw new Error(`overlay: adjustment ${id} is ${row.state}, not proposed`)
    const change = parseChange(row.change)
    if (!change) throw new Error(`overlay: adjustment ${id} holds no change`)
    const facts = await factsOf(tx, row.fullName, own)
    const decision = decideApply(change, by, facts)
    const revisionId = await write(tx, facts.repositoryId, decision)
    await tx
      .update(adjustments)
      .set({
        state: decision.state,
        ...refusalColumns(decision),
        revisionId,
        updatedAt: new Date(),
      })
      .where(eq(adjustments.id, id))
    return stored(id, decision, revisionId)
  })
}

async function factsOf(
  tx: Tx,
  fullName: string,
  own?: string,
): Promise<AdjustmentFacts & { repositoryId: number }> {
  // The repository row is locked so two adjustments never apply over the same overlay.
  const [repo] = await tx
    .select({
      id: repository.id,
      fullName: repository.fullName,
      approvedRecipeEgress: repository.approvedRecipeEgress,
    })
    .from(repository)
    .where(eq(repository.fullName, fullName))
    .for('update')
  if (!repo) throw new Error(`overlay: unknown repository ${fullName}`)
  const [active] = await tx
    .select({ value: revisions.value })
    .from(revisions)
    .where(activeOverlay(repo.id))
  return {
    repositoryId: repo.id,
    repository: repo.fullName,
    approvedRecipeEgress: repo.approvedRecipeEgress,
    overlay: readOverlay(active?.value),
    own,
  }
}

function activeOverlay(repositoryId: number) {
  return and(
    eq(revisions.repositoryId, repositoryId),
    eq(revisions.section, 'overlay'),
    eq(revisions.state, 'active'),
  )
}

/** The new active overlay revision of an applied decision, the one before it kept as `previous`. */
async function write(tx: Tx, repositoryId: number, decision: Decision): Promise<number | null> {
  if (decision.state !== 'applied') return null
  await tx.update(revisions).set({ state: 'previous' }).where(activeOverlay(repositoryId))
  const [row] = await tx
    .insert(revisions)
    .values({
      repositoryId,
      section: 'overlay',
      value: decision.overlay satisfies Overlay,
      state: 'active',
    })
    .returning({ id: revisions.id })
  return row.id
}

function refusalColumns(decision: Decision) {
  return decision.state === 'refused'
    ? { refusal: decision.refusal.reason, refusalDetail: decision.refusal.detail }
    : {}
}

function stored(id: number, decision: Decision, revisionId: number | null): Stored {
  return {
    id,
    state: decision.state,
    ...(decision.state === 'refused' ? { refusal: decision.refusal.detail } : {}),
    ...(revisionId ? { revisionId } : {}),
  }
}
