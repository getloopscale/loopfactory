import { isDeepStrictEqual as equal } from 'node:util'
import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Overlay, OverlayView } from '../../shared/overlay'
import type { Database } from '../db'
import { configurationRevision, overlayAdjustment as adjustments, repository } from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { candidate } from '../evals/configuration-check'
import { compare, sample, WINDOW } from '../metrics/overlay-measure'
import { ActionRefused } from '../panel/actions'
import { saveConfiguration } from '../panel/repository-configuration'
import { patchProblem, undoManualSettings } from '../panel/work'
import {
  adjusted,
  currentOverlay,
  overlaps,
  reverse,
  type Inheritance,
  type ReadInheritance,
  type Project,
} from './overlay'
import { activeConfiguration, lastInstructionEdit } from './role-instructions'
import { githubAppFromEnv } from './deps'
import { readRecipe } from './recipe'
import { SETTINGS_LOCK } from './settings'

const ids = z.array(z.number().int().positive()).max(100)
export const overlayAction = z.union([
  z.strictObject({
    action: z.literal('propose'),
    mode: z.enum(['trial', 'auto']),
    reason: z.string().trim().min(1).max(2000),
    change: z.record(z.string(), z.unknown()),
    evidence: z.strictObject({ tasks: ids, findings: ids }),
  }),
  z.strictObject({ action: z.enum(['apply', 'undo', 'keep']), id: z.number().int().positive() }),
])
type Action = z.infer<typeof overlayAction>
type Proposal = Extract<Action, { action: 'propose' }>
type Row = typeof adjustments.$inferSelect
type Enqueue = (id: number) => Promise<unknown>

async function lock(db: Database, name: string) {
  const [repo] = await db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName})=lower(${name})`)
    .for('update')
  if (!repo?.enabled) throw new ActionRefused('Unknown or disabled repository')
  return repo
}

async function save(db: Database, repo: Project, overlay: Overlay) {
  await db
    .update(repository)
    .set({ overlay, updatedAt: new Date() })
    .where(eq(repository.id, repo.id))
}

export const liveInheritance: ReadInheritance = async (name) => {
  const { token } = await githubAppFromEnv().installationToken(name)
  return { recipe: await readRecipe(name, token) }
}

async function validate(repo: Project, change: Proposal['change'], read: ReadInheritance) {
  // Only a proposal touching inherited inputs needs a remote read.
  if (Array.isArray(change.checks) && !change.checks.length) return 'Cannot remove existing checks.'
  const needsRecipe = change.egress || (!repo.checks?.length && (change.checks || change.addChecks))
  const source: Inheritance | null = needsRecipe ? await read(repo.fullName).catch(() => null) : {}
  if (!source) return 'Cannot verify the current recipe. Try again when it is available.'
  const next = adjusted(repo, change, source)
  if (typeof next === 'string') return next
  // The recipe has its own schema. Validate just the commands owned by this overlay.
  return patchProblem({ checks: next.checks, fixes: next.fixes, egress: next.egress }, []) ?? next
}

async function busy(db: Database, repo: Project) {
  const [row] = await db
    .select({ id: adjustments.id })
    .from(adjustments)
    .where(and(eq(adjustments.repositoryId, repo.id), eq(adjustments.state, 'applied')))
  return !!row
}

async function apply(db: Database, repo: Project, row: Row) {
  const appliedAt = new Date()
  const before = await sample(db, repo.fullName, appliedAt, 'before')
  await save(db, repo, row.next)
  const [result] = await db
    .update(adjustments)
    .set({
      state: 'applied',
      appliedAt,
      before,
      outcome:
        before.tasks.length < WINDOW
          ? 'Too few earlier tasks for an automatic decision. The owner can keep or undo this change.'
          : null,
    })
    .where(eq(adjustments.id, row.id))
    .returning()
  return result
}

/** Specialists can propose only. The owner route supplies the person identity itself. */
export function proposeAdjustment(
  db: Database,
  name: string,
  proposer: Row['proposer'],
  proposal: Proposal,
  enqueue?: Enqueue,
  own?: string,
  read: ReadInheritance = liveInheritance,
) {
  return db.transaction(async (tx) => {
    const repo = await lock(tx, name)
    const { change, mode, reason, evidence } = proposal
    const gated =
      !!change.instructions &&
      (isFactoryRepository(repo.fullName) || isFactoryRepository(repo.fullName, own))
    const next =
      gated && Object.keys(change).length !== 1
        ? 'Evaluate factory instructions separately.'
        : await validate(repo, change, read)
    const refused = typeof next === 'string'
    let revisionId: number | undefined
    if (gated && !refused) {
      const instructions = await activeConfiguration(tx, repo.fullName, 'instructions')
      const [revision] = await tx
        .insert(configurationRevision)
        .values({
          section: 'overlay',
          repositoryId: repo.id,
          state: 'pending',
          value: currentOverlay({ ...repo, overlay: next }, instructions).instructions!,
        })
        .returning()
      revisionId = revision.id
    }
    const [row] = await tx
      .insert(adjustments)
      .values({
        repositoryId: repo.id,
        revisionId,
        proposer,
        mode,
        reason,
        evidence,
        change,
        previous: repo.overlay,
        next: refused ? repo.overlay : next,
        state: refused ? 'refused' : 'proposed',
        outcome: refused ? next : null,
        decidedAt: refused ? new Date() : null,
      })
      .returning()
    if (revisionId) {
      if (!enqueue) throw new ActionRefused('Evaluation queue is required.')
      await enqueue(revisionId)
    }
    if (!refused && !gated && mode === 'auto' && !(await busy(tx, repo)))
      return apply(tx, repo, row)
    return row
  })
}

// The repository lock orders inserts. An older trial may only apply if no newer active
// adjustment wrote the same fields, keeping that order valid for undo as well.
async function laterEdits(db: Database, row: Row) {
  return db
    .select({
      change: adjustments.change,
      previous: adjustments.previous,
      next: adjustments.next,
      state: adjustments.state,
    })
    .from(adjustments)
    .where(
      and(
        eq(adjustments.repositoryId, row.repositoryId),
        sql`${adjustments.id} > ${row.id}`,
        sql`${adjustments.change}->'manualInstructions' is null`,
        sql`(${adjustments.state} in ('applied','kept') or
         (${adjustments.state}='undone' and ${adjustments.change}->'manual' is not null))`,
      ),
    )
}

async function undo(db: Database, repo: Project, row: Row, outcome: string, after = row.after) {
  const later = await laterEdits(db, row)
  if (row.proposer === 'person' && row.change.manual) {
    const fields = Object.keys(row.change.manual)
    if (
      later.some(
        (edit) =>
          edit.state === 'kept' &&
          edit.change.manual &&
          fields.some((key) => Object.hasOwn(edit.change.manual as object, key)),
      )
    )
      throw new ActionRefused('A later owner edit conflicts with this undo.')
    await undoManualSettings(db, repo, row)
  } else {
    const next = { ...row.next }
    // A direct edit retires the old override even if a later adjustment reuses its value.
    for (const key of ['fixes', 'runLimitMinutes'] as const)
      if (
        later.some((edit) => edit.change.manual && Object.hasOwn(edit.change.manual as object, key))
      )
        delete next[key]
    const restored = reverse(
      repo.overlay,
      row.previous,
      next,
      later.filter((edit) => !edit.change.manual),
    )
    if (typeof restored === 'string') throw new ActionRefused(restored)
    await save(db, repo, restored)
  }
  const [result] = await db
    .update(adjustments)
    .set({ state: 'undone', outcome, after, decidedAt: new Date() })
    .where(eq(adjustments.id, row.id))
    .returning()
  return result
}

export function ownerAdjustment(
  db: Database,
  name: string,
  action: Action,
  enqueue?: Enqueue,
  read: ReadInheritance = liveInheritance,
) {
  if (action.action === 'propose')
    return proposeAdjustment(db, name, 'person', action, enqueue, undefined, read)
  return db.transaction(async (tx) => {
    if (action.action === 'apply') {
      // Match the evaluation job's lock order before taking the project lock.
      const [proposal] = await tx
        .select({ revision: adjustments.revisionId })
        .from(adjustments)
        .where(eq(adjustments.id, action.id))
      if (proposal?.revision) {
        await tx.execute(sql`select pg_advisory_xact_lock(${SETTINGS_LOCK})`)
        await tx.execute(sql`lock table repository in share row exclusive mode`)
      }
    }
    const repo = await lock(tx, name)
    const [row] = await tx
      .select()
      .from(adjustments)
      .where(and(eq(adjustments.id, action.id), eq(adjustments.repositoryId, repo.id)))
    if (!row) throw new ActionRefused('Unknown adjustment')
    if (action.action === 'keep') {
      if (row.state !== 'applied' || !row.before || row.before.tasks.length >= WINDOW)
        throw new ActionRefused('Only an adjustment without a full baseline can be kept manually.')
      const [kept] = await tx
        .update(adjustments)
        .set({
          state: 'kept',
          outcome: 'Kept by the owner without a full baseline.',
          decidedAt: new Date(),
        })
        .where(eq(adjustments.id, row.id))
        .returning()
      return kept
    }
    if (action.action === 'undo') {
      if (row.state !== 'applied' && row.state !== 'kept')
        throw new ActionRefused('This adjustment is not active.')
      if (row.proposer === 'person' && row.change.manualInstructions && row.revisionId) {
        const [latest] = await tx
          .select()
          .from(configurationRevision)
          .where(
            and(
              eq(configurationRevision.repositoryId, repo.id),
              eq(configurationRevision.section, 'instructions'),
            ),
          )
          .orderBy(desc(configurationRevision.id))
          .limit(1)
        if (!latest || latest.state === 'pending')
          throw new ActionRefused('Wait for the current instruction revision.')
        const instructions = await activeConfiguration(tx, repo.fullName, 'instructions')
        const restored = reverse({ instructions }, row.previous, row.next)
        if (typeof restored === 'string') throw new ActionRefused(restored)
        const { last } = await lastInstructionEdit(
          tx,
          repo.id,
          row.previous.instructions ?? {},
          row.next.instructions ?? {},
        )
        if (last?.id !== row.id)
          throw new ActionRefused('A later instruction conflicts with this undo.')
        await saveConfiguration(
          tx,
          {
            section: 'instructions',
            repository: repo.fullName,
            expected: latest.id,
            value: restored.instructions ?? {},
          },
          async (id) => {
            if (!enqueue) throw new ActionRefused('Evaluation queue is required.')
            await enqueue(id)
          },
        )
        const [updated] = await tx.select().from(adjustments).where(eq(adjustments.id, row.id))
        return updated
      }
      return undo(tx, repo, row, 'Undone by the owner.')
    }
    if (row.state === 'refused')
      throw new ActionRefused(row.outcome ?? 'This proposal was refused.')
    if (row.state !== 'proposed' || (await busy(tx, repo)))
      throw new ActionRefused('Only one adjustment can be measured at a time.')
    if (
      !equal(repo.overlay, row.previous) ||
      (await laterEdits(tx, row)).some((edit) => !edit.change.manual && overlaps(row, edit))
    )
      throw new ActionRefused('The proposal is stale. Propose it again.')
    const next = await validate(repo, row.change, read)
    if (typeof next === 'string') {
      const [refused] = await tx
        .update(adjustments)
        .set({ state: 'refused', outcome: next, decidedAt: new Date() })
        .where(eq(adjustments.id, row.id))
        .returning()
      return refused
    }
    if (!equal(next, row.next)) throw new ActionRefused('The proposal is stale. Propose it again.')
    if (row.revisionId) {
      const [revision] = await tx
        .select()
        .from(configurationRevision)
        .where(eq(configurationRevision.id, row.revisionId))
      const base = await activeConfiguration(tx, name, 'instructions')
      if (
        !row.evaluatedAt ||
        !equal(revision.value, currentOverlay({ ...repo, overlay: row.next }, base).instructions) ||
        revision.fingerprint !== (await candidate(tx, row.revisionId, true)).digest
      )
        throw new ActionRefused('A current passing pnpm evals:check is required.')
    }
    return apply(tx, repo, row)
  })
}

export async function measureAdjustments(db: Database) {
  const pending = await db
    .select({ id: adjustments.id, name: repository.fullName })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(and(eq(adjustments.state, 'applied'), eq(repository.enabled, true)))
  for (const item of pending)
    await db.transaction(async (tx) => {
      const repo = await lock(tx, item.name)
      const [row] = await tx
        .select()
        .from(adjustments)
        .where(
          and(
            eq(adjustments.id, item.id),
            eq(adjustments.repositoryId, repo.id),
            eq(adjustments.state, 'applied'),
          ),
        )
      if (!row?.appliedAt || !row.before) return
      const after = await sample(tx, repo.fullName, row.appliedAt, 'after')
      const result = compare(row.before, after)
      if (result?.state === 'undone') return undo(tx, repo, row, result.outcome, after)
      await tx
        .update(adjustments)
        .set({ after, ...result, decidedAt: result ? new Date() : null })
        .where(eq(adjustments.id, row.id))
    })
}

export async function overlayView(
  db: Database,
  repo: Project,
  read: ReadInheritance = liveInheritance,
): Promise<OverlayView> {
  const rows = await db
    .select()
    .from(adjustments)
    .where(eq(adjustments.repositoryId, repo.id))
    .orderBy(desc(adjustments.id))
  const source = await read(repo.fullName).catch(() => null)
  const current = currentOverlay(
    repo,
    await activeConfiguration(db, repo.fullName, 'instructions'),
    source ?? {},
  )
  if (!source && !repo.checks?.length) current.checks = repo.overlay.checks ?? []
  return {
    current,
    recipeUnavailable: !source,
    inheritedChecks: !repo.checks?.length,
    history: rows.map(
      ({
        id,
        proposer,
        reason,
        evidence,
        mode,
        state,
        change,
        outcome,
        before,
        after,
        at,
        revisionId,
        evaluatedAt,
      }) => ({
        id,
        proposer,
        reason,
        evidence,
        mode,
        state,
        change,
        outcome,
        before,
        after,
        at: at.toISOString(),
        canKeep: state === 'applied' && !!before && before.tasks.length < WINDOW,
        evaluation: evaluatedAt ? 'passed' : revisionId && state === 'proposed' ? 'pending' : null,
      }),
    ),
  }
}
