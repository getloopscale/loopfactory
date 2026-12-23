import { DEFAULT_CHECKS } from '../factory/evidence'
import { projectChecks } from '../factory/repo-config'
import { withRecipe, type Recipe } from '../factory/recipe'
import { isDeepStrictEqual as same } from 'node:util'
import { and, asc, desc, eq, isNotNull, sql } from 'drizzle-orm'
import {
  EMPTY_EXTRAS,
  type Measures,
  type Overlay,
  type OverlayDetail,
  type Proposal,
} from '../../shared/overlay'
import type { Database } from '../db'
import { overlayAdjustment as changes, repository } from '../db/schema'
import { eligible } from '../evals/overlay'
import { provenAfter } from '../factory/prove-checks'
import { ActionRefused } from '../panel/actions'
import { compare, sample, WINDOW } from './measure'
import { adjust, current, needsEvaluation, reverse, type Project } from './policy'

type Row = typeof changes.$inferSelect
async function locked(db: Database, name: string) {
  const [row] = await db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName})=lower(${name})`)
    .for('update')
  if (!row?.enabled) throw new ActionRefused('Repository is not enabled')
  return row
}

async function write(db: Database, project: Project, value: Overlay) {
  const { checks, fixes, runLimitMinutes, ...overlay } = value
  const { checksProven, checksProvenSha } = provenAfter(project, checks)
  await db
    .update(repository)
    .set({
      checks,
      fixes,
      runLimitMinutes,
      overlay: same(overlay, EMPTY_EXTRAS) ? null : overlay,
      ...(!same(checks, project.checks) ? { checksProven, checksProvenSha } : {}),
      updatedAt: new Date(),
    })
    .where(eq(repository.id, project.id))
}

async function apply(db: Database, project: Project, row: Row, automatic: boolean) {
  if (row.state !== 'proposed') throw new ActionRefused('This proposal is no longer pending')
  const [active] = await db
    .select({ id: changes.id })
    .from(changes)
    .where(and(eq(changes.repositoryId, project.id), eq(changes.state, 'applied')))
  if (active) {
    if (automatic) return row
    throw new ActionRefused('Another adjustment is being measured')
  }
  const before = current(project)
  const after = adjust(before, row.proposal.change, automatic ? 'automatic' : 'owner')
  // The proposal already passed owner validation under this repository lock.
  if (automatic && typeof after === 'string') return row
  if (!same(before, row.before) || (typeof after !== 'string' && !same(after, row.after)))
    throw new ActionRefused('The overlay changed. Propose the adjustment again.')
  // A pending proposal can predate a stricter policy. Record the refusal under the same lock.
  if (typeof after === 'string') {
    const [refused] = await db
      .update(changes)
      .set({ state: 'refused', decision: after, endedAt: new Date() })
      .where(eq(changes.id, row.id))
      .returning()
    return refused
  }
  if (
    needsEvaluation(project.fullName, row.proposal.change) &&
    (automatic || !(await eligible(db, project, row)))
  )
    throw new ActionRefused('The owner must run pnpm evals:check for this proposal first')
  const baseline = await sample(db, project.fullName)
  await write(db, project, after)
  const [result] = await db
    .update(changes)
    .set({
      state: 'applied',
      appliedAt: new Date(),
      baseline,
      decision: automatic ? 'Applied automatically' : 'Applied by the owner',
    })
    .where(eq(changes.id, row.id))
    .returning()
  return result
}

export function propose(db: Database, name: string, proposal: Proposal) {
  return db.transaction(async (tx) => {
    const project = await locked(tx, name)
    const before = current(project)
    const after = adjust(before, proposal.change, 'owner')
    const refused = typeof after === 'string'
    const [row] = await tx
      .insert(changes)
      .values({
        repositoryId: project.id,
        before,
        proposal,
        after: refused ? before : after,
        state: refused ? 'refused' : 'proposed',
        decision: refused ? after : null,
        endedAt: refused ? new Date() : null,
      })
      .returning()
    if (refused || proposal.mode === 'trial' || needsEvaluation(project.fullName, proposal.change))
      return row
    return apply(tx, project, row, true)
  })
}

function settled(measured: Measures, state: 'kept' | 'undone', reason: string, at: Date): Measures {
  return { ...measured, settlement: { state, reason, at: at.toISOString() } }
}

async function undo(
  db: Database,
  project: Project,
  row: Row,
  reason: string,
  regression?: Measures,
) {
  if (row.state !== 'applied' && row.state !== 'kept')
    throw new ActionRefused('This adjustment is not active')
  const history = await db
    .select({ id: changes.id, before: changes.before, after: changes.after, state: changes.state })
    .from(changes)
    .where(and(eq(changes.repositoryId, project.id), isNotNull(changes.appliedAt)))
    .orderBy(asc(changes.appliedAt), asc(changes.id))
  const index = history.findIndex((edit) => edit.id === row.id)
  if (index < 0) throw new ActionRefused('Missing application history')
  const { restored, conflicts } = reverse(
    current(project),
    row.before,
    row.after,
    history.slice(0, index),
    history.slice(index + 1),
  )
  if (conflicts.length) {
    if (!regression)
      throw new ActionRefused('Undo later changes to ' + conflicts.join(', ') + ' first')
    reason += '. Preserved later edits to ' + conflicts.join(', ')
  }
  await write(db, project, restored)
  const endedAt = new Date()
  let measured = row.measured
  if (regression) measured = settled(regression, 'undone', reason, endedAt)
  // Older kept rows stored the verdict only in the fields about to record the undo.
  else if (row.state === 'kept' && measured && !measured.settlement && row.decision && row.endedAt)
    measured = settled(measured, 'kept', row.decision, row.endedAt)
  await db
    .update(changes)
    .set({ measured, state: 'undone', decision: reason, endedAt })
    .where(eq(changes.id, row.id))
}

export function ownerAction(db: Database, name: string, id: number, action: 'apply' | 'undo') {
  return db.transaction(async (tx) => {
    const project = await locked(tx, name)
    const [row] = await tx
      .select()
      .from(changes)
      .where(and(eq(changes.id, id), eq(changes.repositoryId, project.id)))
    if (!row) throw new ActionRefused('Unknown adjustment for this repository')
    if (action === 'apply') await apply(tx, project, row, false)
    else await undo(tx, project, row, 'Undone by the owner')
  })
}

// Called inside the settings/proof transaction. A direct edit is already approved
// and is never automatically reversed by the experiment loop.
export async function manualEdit(
  db: Database,
  previous: Project,
  project: Project,
  reason: string,
) {
  const before = current(previous)
  const after = current(project)
  if (same(before, after)) return
  const change = Object.fromEntries(
    Object.entries(after).filter(([key, value]) => !same(before[key as keyof Overlay], value)),
  )
  const now = new Date()
  await db.insert(changes).values({
    repositoryId: project.id,
    before,
    after,
    state: 'kept',
    manual: true,
    appliedAt: now,
    endedAt: now,
    decision: reason,
    proposal: {
      proposer: 'person',
      reason,
      mode: 'auto',
      change,
      evidence: { tasks: [], findings: [] },
    },
  })
}

export async function overlayDetail(
  db: Database,
  project: Project,
  recipe?: Recipe | null,
): Promise<OverlayDetail> {
  const rows = await db
    .select()
    .from(changes)
    .where(eq(changes.repositoryId, project.id))
    .orderBy(desc(changes.id))
  return {
    current: current(project),
    effectiveChecks:
      recipe === null
        ? null
        : projectChecks(
            withRecipe(
              {
                egress: project.egress,
                checks: project.checks?.length ? project.checks : undefined,
                integrationChecks: project.integrationChecks,
                overlay: project.overlay ?? undefined,
              },
              recipe,
            ),
            DEFAULT_CHECKS,
          ),
    history: await Promise.all(
      rows.map(async (r) => ({
        ...r.proposal,
        id: r.id,
        state: r.state,
        manual: r.manual,
        decision: r.decision,
        baseline: r.baseline,
        measured: r.measured,
        createdAt: r.createdAt.toISOString(),
        appliedAt: r.appliedAt?.toISOString() ?? null,
        endedAt: r.endedAt?.toISOString() ?? null,
        needsEval: needsEvaluation(project.fullName, r.proposal.change),
        evaluated: await eligible(db, project, r),
      })),
    ),
  }
}

export async function measureAdjustments(db: Database) {
  const active = await db
    .select({ name: repository.fullName, id: changes.id })
    .from(changes)
    .innerJoin(repository, eq(repository.id, changes.repositoryId))
    .where(and(eq(changes.state, 'applied'), eq(repository.enabled, true)))
  for (const item of active)
    await db.transaction(async (tx) => {
      const project = await locked(tx, item.name)
      const [row] = await tx
        .select()
        .from(changes)
        .where(and(eq(changes.id, item.id), eq(changes.state, 'applied')))
      if (!row?.appliedAt || !row.baseline) return
      const measured = await sample(tx, project.fullName, row.appliedAt)
      // An empty baseline is frozen at application and can never fill up.
      const verdict =
        !row.baseline.tasks.length && measured.tasks.length === WINDOW
          ? {
              state: 'kept' as const,
              reason: 'No completed tasks before application to compare against',
            }
          : compare(row.baseline, measured)
      if (!verdict) {
        await tx.update(changes).set({ measured }).where(eq(changes.id, row.id))
        return
      }
      if (verdict.state === 'undone') return undo(tx, project, row, verdict.reason, measured)
      const endedAt = new Date()
      await tx
        .update(changes)
        .set({
          measured: settled(measured, 'kept', verdict.reason, endedAt),
          state: 'kept',
          decision: verdict.reason,
          endedAt,
        })
        .where(eq(changes.id, row.id))
    })
}
