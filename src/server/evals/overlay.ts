import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, eq } from 'drizzle-orm'
import type { Database } from '../db'
import { overlayAdjustment as adjustments, repository } from '../db/schema'
import { current, needsEvaluation } from '../overlay/policy'

type Candidate = typeof adjustments.$inferSelect

// Hash the stored JSONB representation so both readers use the same key order.
export function candidateKey(row: Pick<Candidate, 'id' | 'repositoryId' | 'before' | 'after'>) {
  return createHash('sha256')
    .update(JSON.stringify([row.id, row.repositoryId, row.before, row.after]))
    .digest('hex')
}

export async function candidateForCheck(db: Database, value: string) {
  const [found] = await db
    .select({ row: adjustments, project: repository })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(and(eq(adjustments.id, Number(value)), eq(adjustments.state, 'proposed')))
  if (
    !found ||
    !needsEvaluation(found.project.fullName, found.row.proposal.change) ||
    !isDeepStrictEqual(current(found.project), found.row.before)
  )
    throw new Error('Expected a current factory overlay proposal')
  return found.row
}

export async function recordCandidatePass(db: Database, row: Candidate) {
  await db
    .update(adjustments)
    .set({ evaluation: candidateKey(row) })
    .where(and(eq(adjustments.id, row.id), eq(adjustments.state, 'proposed')))
}
