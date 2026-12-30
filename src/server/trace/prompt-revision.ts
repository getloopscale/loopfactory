import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm'

import type { Overlay } from '../../shared/overlay'
import type { Instructions, Revision } from '../../shared/repository-configuration'
import type { Database } from '../db'
import { configurationRevision as revisions, repository } from '../db/schema'
import { overlaidInstructions } from '../factory/overlay'

/**
 * The revision of a role's prompt that LoopTrace groups prompt usage by (`prompt.revision`, #1895): the id of the
 * last `configuration_revision` row that changed the role's instructions, the owner's with the overlay's appended,
 * as a run reads them. 0 is a role the owner never gave instructions to. Only rows that were in force count: a
 * pending, failed or superseded row was never what a pass ran with.
 */

export type RevisionRow = {
  id: number
  section: string
  state: Revision['state']
  value: unknown
}

const APPLIED: Revision['state'][] = ['active', 'previous']

export function promptRevision(role: string, rows: RevisionRow[]): number {
  let instructions: Instructions = {}
  let overlay: Overlay | undefined
  let text = ''
  let revision = 0
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    if (!APPLIED.includes(row.state)) continue
    if (row.section === 'instructions') instructions = (row.value ?? {}) as Instructions
    else if (row.section === 'overlay') overlay = row.value as Overlay
    else continue
    const now = (overlaidInstructions(instructions, overlay) as Record<string, string | undefined>)[
      role
    ]
    if ((now ?? '') !== text) {
      text = now ?? ''
      revision = row.id
    }
  }
  return revision
}

/** The revision of `role`'s prompt in `repositoryName` at `at`, from the rows stored by then. */
export async function promptRevisionAt(
  db: Database,
  repositoryName: string,
  role: string,
  at: Date,
): Promise<number> {
  const rows = await db
    .select({
      id: revisions.id,
      section: revisions.section,
      state: revisions.state,
      value: revisions.value,
    })
    .from(revisions)
    .innerJoin(repository, eq(repository.id, revisions.repositoryId))
    .where(
      and(
        sql`lower(${repository.fullName}) = lower(${repositoryName})`,
        inArray(revisions.section, ['instructions', 'overlay']),
        inArray(revisions.state, APPLIED),
        lte(revisions.at, at),
      ),
    )
    .orderBy(asc(revisions.id))
  return promptRevision(role, rows)
}
