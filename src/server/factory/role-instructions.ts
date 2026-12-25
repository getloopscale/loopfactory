import { activeChanges, supplement } from './overlay'
import { and, eq, sql } from 'drizzle-orm'
import type { AgentRole } from '../../shared/panel'
import type { Instructions, Rules, Section } from '../../shared/repository-configuration'
import type { Database } from '../db'
import { configurationRevision as revisions, repository } from '../db/schema'

export async function activeConfiguration<S extends Section>(
  db: Database,
  name: string,
  section: S,
  changes?: import('../../shared/overlay').OverlayChange[],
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
  const value =
    section === 'instructions'
      ? supplement((row?.value ?? {}) as Instructions, changes ?? (await activeChanges(db, name)))
      : (row?.value ?? {})
  return value as S extends 'instructions' ? Instructions : Rules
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
