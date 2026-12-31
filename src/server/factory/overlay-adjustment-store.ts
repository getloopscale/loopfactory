import { and, asc, desc, eq, gt, gte, inArray, lt, ne } from 'drizzle-orm'

import type {
  AdjustmentEvidence,
  AdjustmentMode,
  AdjustmentProposer,
  AdjustmentState,
  Overlay,
} from '../../shared/overlay'
import type { Database } from '../db'
import {
  agentRun,
  configurationRevision as revisions,
  decision as decisions,
  evidence,
  overlayAdjustment as adjustments,
  repository,
  stageEvent,
  task,
} from '../db/schema'
import { byPerson } from '../metrics/history'
import { isSendBack } from '../scoring/calibration'
import { reportEnforcement } from '../trust/enforcement'

import { readOverlay } from './overlay'
import {
  applyChange,
  decideAdjustment,
  decideApply,
  enforcementOfDecision,
  parseChange,
  type AdjustmentFacts,
  type Decision,
} from './overlay-adjustment'
import {
  ADJUSTMENT_MEASURE,
  decideMeasure,
  windowEnds,
  type MeasureConfig,
  type TaskFacts,
} from './overlay-adjustment-measure'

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
  let decided: Decision | undefined
  const result = await db.transaction(async (tx) => {
    const facts = await factsOf(tx, proposal.repository, own)
    const decision = decideAdjustment(change, proposal.mode, facts)
    decided = decision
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
        ...(decision.state === 'applied' ? { appliedAt: new Date() } : {}),
      })
      .returning({ id: adjustments.id })
    return stored(row.id, decision, revisionId)
  })
  reportRefusal(result.id, decided)
  return result
}

/**
 * A refusal for loosening a gate, reported once its row is committed (#1960). The job is keyed by the adjustment, so
 * refusing it again on apply is the same event.
 */
function reportRefusal(id: number, decision: Decision | undefined): void {
  const event = decision && enforcementOfDecision(id, decision)
  if (event) reportEnforcement(event)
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
  let decided: Decision | undefined
  const result = await db.transaction(async (tx) => {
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
    decided = decision
    const revisionId = await write(tx, facts.repositoryId, decision)
    await tx
      .update(adjustments)
      .set({
        state: decision.state,
        ...refusalColumns(decision),
        revisionId,
        ...(decision.state === 'applied' ? { appliedAt: new Date() } : {}),
        updatedAt: new Date(),
      })
      .where(eq(adjustments.id, id))
    return stored(id, decision, revisionId)
  })
  reportRefusal(id, decided)
  return result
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
  return activate(tx, repositoryId, decision.overlay)
}

async function activate(tx: Tx, repositoryId: number, overlay: Overlay): Promise<number> {
  await tx.update(revisions).set({ state: 'previous' }).where(activeOverlay(repositoryId))
  const [row] = await tx
    .insert(revisions)
    .values({ repositoryId, section: 'overlay', value: overlay satisfies Overlay, state: 'active' })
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

export type MeasureResult = { kept: number[]; undone: number[]; undecided: number[] }

/**
 * Measures every applied adjustment whose window has ended (#1730): its repository's tasks after it against the tasks
 * before it. One that got worse is undone, the overlay put back to what it was before it, in the same transaction as
 * its row; one that did not is kept; one with too few tasks stays applied, and its row says why.
 */
export async function measureAdjustments(
  db: Database,
  now: Date = new Date(),
  config: MeasureConfig = ADJUSTMENT_MEASURE,
): Promise<MeasureResult> {
  const result: MeasureResult = { kept: [], undone: [], undecided: [] }
  const rows = await db
    .select({ id: adjustments.id, appliedAt: adjustments.appliedAt, fullName: repository.fullName })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(eq(adjustments.state, 'applied'))
    .orderBy(asc(adjustments.id))
  for (const row of rows) {
    if (!row.appliedAt || now < windowEnds(row.appliedAt, config)) continue
    const tasks = await taskFacts(db, row.fullName, row.appliedAt, config)
    const decided = decideMeasure(tasks, row.appliedAt, now, config)
    if (decided.kind === 'waiting') continue
    const measured = { measure: decided.measure, measuredAt: now, updatedAt: now }
    if (decided.kind === 'undone') {
      const why = await undo(db, row.id, ['applied'], {
        ...measured,
        measureReason: decided.reason,
      })
      if (why === undefined) {
        result.undone.push(row.id)
        continue
      }
      await db
        .update(adjustments)
        .set({ ...measured, measureReason: `${decided.reason} Not undone: ${why}` })
        .where(and(eq(adjustments.id, row.id), eq(adjustments.state, 'applied')))
      result.undecided.push(row.id)
      continue
    }
    await db
      .update(adjustments)
      .set({
        ...measured,
        measureReason: decided.reason,
        ...(decided.kind === 'kept' ? { state: 'kept' as const } : {}),
      })
      .where(and(eq(adjustments.id, row.id), eq(adjustments.state, 'applied')))
    result[decided.kind].push(row.id)
  }
  return result
}

/** What the row of an adjustment the owner undid in the panel says, in place of a measure's reason (#1731). */
export const UNDONE_BY_OWNER = 'Undone by the owner in the panel.'

/**
 * Undoes an applied or kept adjustment because the owner asked (#1731), as the measure undoes one that got worse: the
 * overlay goes back to the one before it, in the same transaction as the row. Answers the reason when nothing changed.
 * Whether the state allows it is asked of `transitions.ts` by the panel action first; this checks it again under lock.
 */
export async function undoAdjustment(db: Database, id: number): Promise<string | undefined> {
  return undo(db, id, ['applied', 'kept'], {
    measureReason: UNDONE_BY_OWNER,
    updatedAt: new Date(),
  })
}

/**
 * Undoes an adjustment in one of the states `from`: the overlay becomes the one active before its revision, with the changes of the
 * adjustments applied after it, still applied or kept, made again on top. When the active overlay is not one an
 * adjustment wrote (a person changed it since), nothing changes and the reason is returned.
 */
async function undo(
  db: Database,
  id: number,
  from: readonly AdjustmentState[],
  columns: Partial<typeof adjustments.$inferInsert>,
): Promise<string | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        state: adjustments.state,
        revisionId: adjustments.revisionId,
        repositoryId: adjustments.repositoryId,
      })
      .from(adjustments)
      .where(eq(adjustments.id, id))
      .for('update')
    if (!row || !from.includes(row.state)) return `it is no longer ${from.join(' or ')}.`
    if (row.revisionId === null) return 'the overlay revision it wrote is gone.'
    // The repository row is locked so no adjustment applies while the overlay is put back.
    await tx
      .select({ id: repository.id })
      .from(repository)
      .where(eq(repository.id, row.repositoryId))
      .for('update')
    const [active] = await tx
      .select({ id: revisions.id })
      .from(revisions)
      .where(activeOverlay(row.repositoryId))
    const later = await tx
      .select({ change: adjustments.change, revisionId: adjustments.revisionId })
      .from(adjustments)
      .where(
        and(
          eq(adjustments.repositoryId, row.repositoryId),
          ne(adjustments.id, id),
          inArray(adjustments.state, ['applied', 'kept']),
          gt(adjustments.revisionId, row.revisionId),
        ),
      )
      .orderBy(asc(adjustments.revisionId))
    const written = new Set([row.revisionId, ...later.map((l) => l.revisionId)])
    if (!active || !written.has(active.id))
      return 'the overlay changed after it by hand; a person undoes it in the repository settings.'
    const [before] = await tx
      .select({ value: revisions.value })
      .from(revisions)
      .where(
        and(
          eq(revisions.repositoryId, row.repositoryId),
          eq(revisions.section, 'overlay'),
          eq(revisions.state, 'previous'),
          lt(revisions.id, row.revisionId),
        ),
      )
      .orderBy(desc(revisions.id))
      .limit(1)
    let overlay: Overlay = readOverlay(before?.value) ?? {}
    for (const l of later) {
      const change = parseChange(l.change)
      if (change) overlay = applyChange(overlay, change)
    }
    await activate(tx, row.repositoryId, overlay)
    await tx
      .update(adjustments)
      .set({ ...columns, state: 'undone' })
      .where(eq(adjustments.id, id))
    return undefined
  })
}

const FINISHED = new Set(['done', 'released', 'handoff', 'failed'])

/** What the measure reads of each task of `fullName` created in the windows before and after `appliedAt`. */
async function taskFacts(
  db: Database,
  fullName: string,
  appliedAt: Date,
  config: MeasureConfig,
): Promise<TaskFacts[]> {
  const span = windowEnds(appliedAt, config).getTime() - appliedAt.getTime()
  const tasks = await db
    .select({ id: task.id, createdAt: task.createdAt })
    .from(task)
    .where(
      and(
        eq(task.repository, fullName),
        gte(task.createdAt, new Date(appliedAt.getTime() - span)),
        lt(task.createdAt, windowEnds(appliedAt, config)),
      ),
    )
  const ids = tasks.map((t) => t.id)
  if (ids.length === 0) return []
  const [events, red, decided, runs] = await Promise.all([
    db
      .select({ taskId: stageEvent.taskId, stage: stageEvent.stage, detail: stageEvent.detail })
      .from(stageEvent)
      .where(inArray(stageEvent.taskId, ids)),
    db
      .selectDistinct({ taskId: evidence.taskId })
      .from(evidence)
      .where(and(inArray(evidence.taskId, ids), eq(evidence.passed, false))),
    db
      .select({ taskId: decisions.taskId, kind: decisions.kind, note: decisions.note })
      .from(decisions)
      .where(inArray(decisions.taskId, ids)),
    db
      .select({ taskId: agentRun.taskId, costUsd: agentRun.costUsd })
      .from(agentRun)
      .where(inArray(agentRun.taskId, ids)),
  ])
  const redIds = new Set(red.map((r) => r.taskId))
  return tasks.map((t) => {
    const own = events.filter((e) => e.taskId === t.id)
    const costs = runs
      .filter((r) => r.taskId === t.id && r.costUsd !== null)
      .map((r) => r.costUsd as number)
    return {
      createdAt: t.createdAt,
      finished: own.some((e) => FINISHED.has(e.stage)),
      released: own.some((e) => e.stage === 'released'),
      personDecided: decided.some((d) => d.taskId === t.id && byPerson(d)),
      sentBack: own.some((e) => isSendBack(e.detail)),
      checksRed: redIds.has(t.id),
      costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : undefined,
    }
  })
}
