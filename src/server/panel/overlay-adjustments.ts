import { eq } from 'drizzle-orm'

import type { AdjustmentState } from '../../shared/overlay'
import type { Database } from '../db'
import { overlayAdjustment as adjustments, repository } from '../db/schema'
import { undoAdjustment } from '../factory/overlay-adjustment-store'
import { adjustmentOutcome } from '../factory/transitions'

import { ActionRefused } from './actions'

/**
 * The owner undoes one adjustment of `fullName` from the repository page (#1731). Whether its state allows it is
 * asked of `transitions.ts`; a refusal, and an overlay a person changed by hand since, is an `ActionRefused` with the
 * reason. Answers null when the repository has no adjustment `id`, so an id of another repository changes nothing.
 */
export async function undoAdjustmentByOwner(
  db: Database,
  fullName: string,
  id: number,
): Promise<{ id: number; state: AdjustmentState } | null> {
  const [row] = await db
    .select({ state: adjustments.state, fullName: repository.fullName })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(eq(adjustments.id, id))
  if (!row || row.fullName !== fullName) return null
  const decided = adjustmentOutcome(row.state, 'undo_adjustment')
  if (decided.kind !== 'action') throw new ActionRefused(decided.reason)
  const why = await undoAdjustment(db, id)
  if (why !== undefined) throw new ActionRefused(`Nothing was undone: ${why}`)
  return { id, state: 'undone' }
}
