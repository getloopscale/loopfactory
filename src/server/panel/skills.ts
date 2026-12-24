import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { integrationBranch } from '../../shared/branches'
import {
  skillRoles,
  type SkillsView,
  type SkillSource,
  type SkillBundle,
} from '../../shared/skills'
import type { Database } from '../db'
import { configurationRevision as revisions, repository, setting } from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import {
  activeSkills,
  catalog,
  rolesFor,
  savedSkills,
  selectSkills,
  SKILL_KEY,
} from '../factory/skill-catalog'
import { readSource, safePath } from '../factory/skill-source'
import type { GithubApi } from '../github/pulls'
import type { GithubApp } from '../github/app'
import { ActionRefused } from './actions'

const name = z
  .string()
  .trim()
  .max(201)
  .regex(/^[\w-]+\/[\w.-]+$/)
  .refine(safePath)
const version = z.number().int().nonnegative()
export const skillChange = z.union([
  z.strictObject({
    version,
    source: z.strictObject({
      repository: name,
      ref: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .refine((s) => !/[\s\x00-\x1f]/.test(s)),
      path: z
        .string()
        .trim()
        .refine((p) => !p || safePath(p)),
      allowHooks: z.boolean(),
    }),
  }),
  z.strictObject({
    version,
    scope: z.union([name, z.literal('*')]),
    id: z.string().min(1).max(800),
    roles: z.array(z.enum(skillRoles)).max(5).nullable(),
  }),
])
type Access = {
  api: Pick<GithubApi, 'commitOf' | 'filePaths' | 'readFile'>
  github: Pick<GithubApp, 'installationToken'>
}
type Change = z.infer<typeof skillChange>

type Project = { id: number; name: string; baseBranch: string | null }
async function projectSkills({ github, api }: Access, repo: Project) {
  const { token } = await github.installationToken(repo.name)
  const source = await readSource(
    api,
    token,
    { repository: repo.name, ref: integrationBranch(repo), path: '', allowHooks: false },
    true,
  )
  return source.skills
}

export async function skillsView(
  db: Database,
  { api, github }: Access,
  selected?: string,
): Promise<SkillsView> {
  const repos = await db
    .select({ id: repository.id, name: repository.fullName, baseBranch: repository.baseBranch })
    .from(repository)
    .orderBy(repository.fullName)
  const repo = selected ? repos.find((r) => r.name === selected) : repos[0]
  if (selected && !repo) throw new ActionRefused('Unknown repository')
  const config = await savedSkills(db)
  const target = repo?.name ?? ''
  const active = isFactoryRepository(target) ? await activeSkills(db, target) : config
  let checkout: SkillBundle[] = []
  let checkoutUnavailable = false
  if (repo) {
    try {
      checkout = await projectSkills({ github, api }, repo)
    } catch {
      checkoutUnavailable = true
    }
  }
  const sources = await Promise.all(
    config.sources.map(async ({ repository, ref, path, allowHooks, commit }) => {
      let latest: string | null = null
      try {
        const { token } = await github.installationToken(repository)
        latest = await api.commitOf(repository, token, ref)
      } catch {
        /* A failed read says nothing about the saved pin. */
      }
      return { repository, ref, path, allowHooks, commit, latest }
    }),
  )
  const [revision] =
    repo && isFactoryRepository(target)
      ? await db
          .select({ state: revisions.state })
          .from(revisions)
          .where(and(eq(revisions.repositoryId, repo.id), eq(revisions.section, 'skills')))
          .orderBy(desc(revisions.id))
          .limit(1)
      : []
  const current = new Map(catalog(active, checkout).map((skill) => [skill.id, skill]))
  // A candidate may remove a skill that the last successful evaluation still supplies.
  const proposed = catalog(config, checkout)
  const ids = new Set(proposed.map((s) => s.id))
  const previous = [...current.values()].filter((s) => !ids.has(s.id))
  const entries = [...proposed, ...previous].map((skill) => {
    const { id, name, source, commit } = skill
    const live = current.get(id)
    return {
      id,
      name,
      source,
      commit,
      global: rolesFor(config, skill, '*'),
      override: config.assignments[target.toLowerCase()]?.[id],
      refused: skill.refused,
      active: live && !live.refused ? rolesFor(active, live, target) : [],
      activeCommit: live?.commit,
      previousOnly: !ids.has(id),
    }
  })
  return {
    entries,
    sources,
    version: config.version,
    repository: target,
    repositories: repos.map((r) => r.name),
    checkoutUnavailable,
    evaluation: revision?.state,
  }
}

export async function saveSkills(
  db: Database,
  access: Access,
  change: Change,
  enqueue: (id: number) => Promise<unknown>,
) {
  let pin: SkillSource | undefined
  if ('source' in change) {
    const { token } = await access.github.installationToken(change.source.repository)
    try {
      pin = await readSource(access.api, token, change.source)
    } catch (error) {
      throw new ActionRefused(error instanceof Error ? error.message : 'Cannot read skill source')
    }
  }
  // Snapshot outside the transaction. The revision and its job commit together, and
  // neither the worker nor a repeated measurement follows a moving integration branch.
  const projects = await db
    .select({ id: repository.id, name: repository.fullName, baseBranch: repository.baseBranch })
    .from(repository)
  const snapshots = new Map<number, SkillBundle[]>()
  for (const repo of projects) {
    const relevant = !('scope' in change) || change.scope === '*' || change.scope === repo.name
    if (!relevant) continue
    const checkoutEdit =
      'id' in change && change.id.startsWith('checkout:' + repo.name.toLowerCase() + '/')
    if (isFactoryRepository(repo.name) || checkoutEdit)
      snapshots.set(repo.id, await projectSkills(access, repo))
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SKILL_KEY}))`)
    const config = await savedSkills(tx)
    if (change.version !== config.version)
      throw new ActionRefused('Skill settings changed. Reload before saving.')
    const repos = await tx
      .select({ id: repository.id, name: repository.fullName, baseBranch: repository.baseBranch })
      .from(repository)
    if ('scope' in change) {
      if (change.scope !== '*' && !repos.some((r) => r.name === change.scope))
        throw new ActionRefused('Unknown repository')
      const skill = catalog(config, [...snapshots.values()].flat()).find((s) => s.id === change.id)
      if (!skill) throw new ActionRefused('Unknown skill')
      const assignments = (config.assignments[change.scope.toLowerCase()] ??= {})
      if (change.roles === null) delete assignments[change.id]
      else assignments[change.id] = [...new Set(change.roles)]
    } else if (pin) {
      const source = pin
      config.sources = config.sources.filter(
        (s) =>
          s.repository.toLowerCase() !== source.repository.toLowerCase() || s.path !== source.path,
      )
      config.sources.push(source)
    }
    config.version++
    const value = JSON.stringify(config)
    if (Buffer.byteLength(value) > 4 * 1024 * 1024)
      throw new ActionRefused('Skill catalog exceeds 4 MB')
    for (const scope of Object.keys(config.assignments))
      for (const role of skillRoles) {
        try {
          selectSkills(config, scope, role)
        } catch {
          throw new ActionRefused('Two enabled skills have the same name for ' + role)
        }
      }
    await tx
      .insert(setting)
      .values({ key: SKILL_KEY, value })
      .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: new Date() } })
    for (const repo of repos.filter((r) => isFactoryRepository(r.name))) {
      if ('scope' in change && change.scope !== '*' && change.scope !== repo.name) continue
      const evaluationCheckout = snapshots.get(repo.id)
      const [locked] = await tx
        .select({ name: repository.fullName, baseBranch: repository.baseBranch })
        .from(repository)
        .where(eq(repository.id, repo.id))
        .for('update')
      const original = projects.find((p) => p.id === repo.id)
      if (
        !evaluationCheckout ||
        !locked ||
        locked.name !== original?.name ||
        locked.baseBranch !== original.baseBranch
      )
        throw new ActionRefused('Repository changed. Reload before saving.')
      await tx
        .update(revisions)
        .set({ state: 'superseded' })
        .where(
          and(
            eq(revisions.repositoryId, repo.id),
            eq(revisions.section, 'skills'),
            eq(revisions.state, 'pending'),
          ),
        )
      const [revision] = await tx
        .insert(revisions)
        .values({
          repositoryId: repo.id,
          section: 'skills',
          value: { ...config, evaluationCheckout },
          state: 'pending',
        })
        .returning({ id: revisions.id })
      await enqueue(revision.id)
    }
    return { version: config.version }
  })
}
