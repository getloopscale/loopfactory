import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import {
  associations,
  hasAuthor,
  eligibleAssociations,
  roles,
  triggers,
  type ConfigurationView,
  type Section,
} from '../../shared/repository-configuration'
import type { Database } from '../db'
import { configurationRevision as revisions, repository } from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { loadRepoConfig } from '../factory/repo-config'
import { ROLE_SKILLS } from '../factory/agent-plugin'
import { ActionRefused } from './actions'

const rule = z.strictObject({
  enabled: z.boolean(),
  label: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .refine((label) => [...label].every((c) => c.charCodeAt(0) >= 32))
    .optional(),
  associations: z.array(z.enum(associations)).max(associations.length).optional(),
})
const rules = z.partialRecord(z.enum(triggers), rule).refine(
  (value) =>
    triggers.every((key) => {
      const r = value[key]
      return (
        (!r?.label || key === 'issue_labeled') &&
        (!r?.associations ||
          (hasAuthor(key) && r.associations.every((a) => eligibleAssociations(key).includes(a))))
      )
    }),
  'Unsupported trigger filter',
)
const base = { repository: z.string().min(1).max(201), expected: z.number().int().nonnegative() }
export const changeSchema = z.union([
  z.strictObject({
    ...base,
    section: z.literal('instructions'),
    value: z.partialRecord(
      z.enum(roles),
      z
        .string()
        .trim()
        .max(8000)
        .refine((text) => !text.includes('\0')),
    ),
  }),
  z.strictObject({ ...base, section: z.literal('triggers'), value: rules }),
  z.strictObject({
    ...base,
    section: z.enum(['instructions', 'triggers']),
    restore: z.number().int().nonnegative(),
  }),
])
export type ConfigurationChange = z.infer<typeof changeSchema>
const scope = (id: number, section: Section) =>
  and(eq(revisions.repositoryId, id), eq(revisions.section, section))

export async function configurationView(
  db: Database,
  section: Section,
  name?: string,
  own?: string,
): Promise<ConfigurationView> {
  const repos = await db
    .select({
      id: repository.id,
      name: repository.fullName,
      enabled: repository.enabled,
      reviewExternalPulls: repository.reviewExternalPulls,
    })
    .from(repository)
    .orderBy(repository.fullName)
  const selected = name ? repos.find((r) => r.name === name) : repos[0]
  if (name && !selected) throw new ActionRefused('Unknown repository')
  const rows = selected
    ? await db
        .select()
        .from(revisions)
        .where(scope(selected.id, section))
        .orderBy(desc(revisions.id))
    : []
  const skills: ConfigurationView['skills'] = section === 'instructions' ? { ...ROLE_SKILLS } : {}
  if (selected && section === 'instructions') {
    const config = await loadRepoConfig(db, selected.name)
    for (const role of ['builder', 'planner', 'reviewer', 'lens'] as const)
      if (config.skills?.[role] === false) delete skills[role]
  }
  return {
    repositories: repos.map((r) => r.name),
    repository: selected?.name ?? '',
    repositoryEnabled: selected?.enabled ?? false,
    reviewExternalPulls: selected?.reviewExternalPulls ?? false,
    gated: section === 'instructions' && !!selected && isFactoryRepository(selected.name, own),
    skills,
    history: rows.map(({ id, at, state, value }) => ({ id, at: at.toISOString(), state, value })),
  }
}

/** The repository lock serializes edits with evaluation completion. Zero denotes the original defaults. */
export async function saveConfiguration(
  db: Database,
  change: ConfigurationChange,
  enqueue: (id: number) => Promise<unknown>,
  own?: string,
) {
  return db.transaction(async (tx) => {
    const [repo] = await tx
      .select()
      .from(repository)
      .where(eq(repository.fullName, change.repository))
      .for('update')
    if (!repo) throw new ActionRefused('Unknown repository')
    const where = scope(repo.id, change.section)
    const [latest] = await tx
      .select({ id: revisions.id })
      .from(revisions)
      .where(where)
      .orderBy(desc(revisions.id))
      .limit(1)
    if ((latest?.id ?? 0) !== change.expected)
      throw new ActionRefused('Configuration changed. Reload before saving.')
    const value =
      'value' in change
        ? change.value
        : change.restore === 0
          ? {}
          : (
              await tx
                .select()
                .from(revisions)
                .where(and(where, eq(revisions.id, change.restore)))
            )[0]?.value
    if (!value) throw new ActionRefused('Unknown revision')
    if ('restore' in change && change.section === 'triggers' && !rules.safeParse(value).success)
      throw new ActionRefused('This version contains an unsupported trigger filter.')
    const gated = change.section === 'instructions' && isFactoryRepository(repo.fullName, own)
    await tx
      .update(revisions)
      .set({ state: gated ? 'superseded' : 'previous' })
      .where(and(where, eq(revisions.state, gated ? 'pending' : 'active')))
    const [row] = await tx
      .insert(revisions)
      .values({
        repositoryId: repo.id,
        section: change.section,
        value,
        state: gated ? 'pending' : 'active',
      })
      .returning()
    if (gated) await enqueue(row.id)
    return { id: row.id, state: row.state }
  })
}
