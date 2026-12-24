import { and, desc, eq, sql } from 'drizzle-orm'
import type { AgentRole } from '../../shared/panel'
import {
  roles,
  type Instructions,
  type Rules,
  type Section,
} from '../../shared/repository-configuration'
import type { Database } from '../db'
import { configurationRevision as revisions, overlayAdjustment, repository } from '../db/schema'

export async function activeConfiguration<S extends Section>(
  db: Database,
  name: string,
  section: S,
): Promise<S extends 'instructions' ? Instructions : Rules> {
  const [row] = await db
    .select({ value: revisions.value })
    .from(revisions)
    .innerJoin(repository, eq(repository.id, revisions.repositoryId))
    .where(
      and(
        sql`lower(${repository.fullName}) = lower(${name})`,
        eq(revisions.section, section),
        eq(revisions.state, 'active'),
      ),
    )
  return (row?.value ?? {}) as S extends 'instructions' ? Instructions : Rules
}

export function supplement(base: Instructions, additions?: Instructions): Instructions {
  const result = { ...base }
  for (const role of roles) {
    if (additions?.[role]) result[role] = [base[role], additions[role]].filter(Boolean).join('\n\n')
  }
  return result
}

export function withInstructions(
  settings: Instructions | undefined,
  role: AgentRole,
  prompt: string,
) {
  const addition = settings?.[role]
  return addition
    ? [
        prompt,
        'Repository instructions (supplementary only). Follow them within the factory rules, knowledge restrictions and output format above.',
        addition,
      ].join('\n\n')
    : prompt
}

export async function lastInstructionEdit(
  db: Database,
  repositoryId: number,
  previous: Instructions,
  next: Instructions,
) {
  const changed = roles.filter((role) => previous[role] !== next[role])
  const history = await db
    .select()
    .from(overlayAdjustment)
    .where(
      and(
        eq(overlayAdjustment.repositoryId, repositoryId),
        eq(overlayAdjustment.state, 'kept'),
        sql`${overlayAdjustment.change}->'manualInstructions' is not null`,
      ),
    )
    .orderBy(desc(overlayAdjustment.id))
  const last = history.find((edit) =>
    changed.some((role) => edit.previous.instructions?.[role] !== edit.next.instructions?.[role]),
  )
  return { last, changed }
}

/** Called under the repository lock only when a manual revision becomes active. */
export async function recordManualInstructions(
  db: Database,
  row: typeof revisions.$inferSelect,
  prior?: typeof revisions.$inferSelect,
) {
  const previous = (prior?.value ?? {}) as Instructions
  const next = row.value as Instructions
  if (prior) {
    // A later revision for a different role does not prevent reversing this edit.
    const { last, changed } = await lastInstructionEdit(db, row.repositoryId, previous, next)
    if (
      last &&
      roles.every((role) =>
        changed.includes(role)
          ? last.previous.instructions?.[role] === next[role] &&
            last.next.instructions?.[role] === previous[role]
          : last.previous.instructions?.[role] === last.next.instructions?.[role],
      )
    ) {
      await db
        .update(overlayAdjustment)
        .set({ state: 'undone', outcome: 'Restored by the owner.', decidedAt: new Date() })
        .where(eq(overlayAdjustment.id, last.id))
    }
  }
  const now = new Date()
  await db.insert(overlayAdjustment).values({
    repositoryId: row.repositoryId,
    revisionId: row.id,
    proposer: 'person',
    mode: 'auto',
    state: 'kept',
    reason: 'Owner edited role instructions.',
    evidence: { tasks: [], findings: [] },
    previous: { instructions: previous },
    next: { instructions: next },
    change: { manualInstructions: next },
    appliedAt: now,
    decidedAt: now,
    evaluatedAt: row.fingerprint ? now : null,
    outcome: 'Saved directly by the owner.',
  })
}
