import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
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
  measuredCheckout,
  catalog,
  rolesFor,
  savedSkills,
  roleSelection,
  SKILL_KEY,
} from '../factory/skill-catalog'
import {
  readSource,
  safePath,
  projectSkills,
  type SkillAccess as Access,
} from '../factory/skill-source'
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
type Change = z.infer<typeof skillChange>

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
  const liveSkills = catalog(active, measuredCheckout(active, checkout))
  const current = new Map(liveSkills.map((skill) => [skill.id, skill]))
  const duplicates = new Map(
    skillRoles.map(
      (role) => [role, roleSelection(active, target, role, liveSkills).duplicates] as const,
    ),
  )
  // A candidate may remove a skill that the last successful evaluation still supplies.
  const proposed = catalog(config, checkout)
  const ids = new Set(proposed.map((s) => s.id))
  const previous = [...current.values()].filter((s) => !ids.has(s.id))
  const entries = [...proposed, ...previous].map((skill) => {
    const { id, name, source, commit } = skill
    const live = current.get(id)
    const enabled = live && !live.refused ? rolesFor(active, live, target) : []
    const conflicts = enabled.filter(
      (role) => live && duplicates.get(role)?.has(live.name.toLowerCase()),
    )
    return {
      id,
      name,
      source,
      commit,
      global: rolesFor(config, skill, '*'),
      override: config.assignments[target.toLowerCase()]?.[id],
      refused: skill.refused,
      conflicts,
      active: enabled.filter((role) => !conflicts.includes(role)),
      activeName: live?.name,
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
    .select({
      id: repository.id,
      name: repository.fullName,
      baseBranch: repository.baseBranch,
      enabled: repository.enabled,
    })
    .from(repository)
  // A global change affects working repositories. An explicit edit can also
  // prepare a disabled project before the owner enables it.
  const applies = (repo: { name: string; enabled: boolean }) =>
    'scope' in change && change.scope !== '*' ? change.scope === repo.name : repo.enabled
  const snapshots = new Map<number, SkillBundle[]>()
  // A checkout id belongs to just one repository. Read it first so the same
  // catalog can tell whether deleting an override would add a role.
  const ownsSkill = (repo: { name: string }) =>
    'scope' in change && change.id.startsWith('checkout:' + repo.name.toLowerCase() + '/')
  const origin = projects.find((repo) => applies(repo) && ownsSkill(repo))
  if (origin) snapshots.set(origin.id, await projectSkills(access, origin))
  const removesOnly = (before: Awaited<ReturnType<typeof savedSkills>>) => {
    if (!('scope' in change)) return false
    const skill = catalog(before, origin ? snapshots.get(origin.id) : []).find(
      (s) => s.id === change.id,
    )
    if (!skill) return false
    const current = rolesFor(before, skill, change.scope)
    const inherited = change.scope === '*' ? { ...before, assignments: {} } : before
    const next = change.roles ?? rolesFor(inherited, skill, '*')
    return next.every((role) => current.includes(role))
  }
  const removal = 'scope' in change && removesOnly(await savedSkills(db))
  const needsSnapshot = (repo: { name: string }) =>
    !removal || ownsSkill(repo) || isFactoryRepository(repo.name)
  for (const repo of projects) {
    if (!applies(repo) || !needsSnapshot(repo) || snapshots.has(repo.id)) continue
    try {
      snapshots.set(repo.id, await projectSkills(access, repo))
    } catch (error) {
      if (!removal || !isFactoryRepository(repo.name)) throw error
      // Keep the proposal gated. finishCheck must still read the live checkout
      // and match this measured snapshot before it can activate the removal.
      snapshots.set(repo.id, (await activeSkills(db, repo.name)).evaluationCheckout ?? [])
    }
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SKILL_KEY}))`)
    const before = await savedSkills(tx)
    const config = { ...before, assignments: { ...before.assignments } }
    if (change.version !== config.version || (removal && !removesOnly(before)))
      throw new ActionRefused('Skill settings changed. Reload before saving.')
    const repos = await tx
      .select({
        id: repository.id,
        name: repository.fullName,
        baseBranch: repository.baseBranch,
        enabled: repository.enabled,
      })
      .from(repository)
    if ('scope' in change) {
      if (change.scope !== '*' && !repos.some((r) => r.name === change.scope))
        throw new ActionRefused('Unknown repository')
      const skill = catalog(config, [...snapshots.values()].flat()).find((s) => s.id === change.id)
      if (!skill) throw new ActionRefused('Unknown skill')
      const scope = change.scope.toLowerCase()
      const assignments = { ...before.assignments[scope] }
      config.assignments[scope] = assignments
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
    const validate = (scope: string, checkout: SkillBundle[]) => {
      // Compare the same checkout before and after the edit. Existing duplicates can
      // be repaired one row at a time, but no role can gain a new collision.
      const proposed = catalog(config, checkout)
      const original = catalog(before, checkout)
      for (const role of skillRoles) {
        const { duplicates } = roleSelection(config, scope, role, proposed)
        if (!duplicates.size) continue
        const prior = roleSelection(before, scope, role, original).duplicates
        for (const [name, ids] of duplicates) {
          if (ids.some((id) => !prior.get(name)?.includes(id)))
            throw new ActionRefused(
              'Two enabled skills have the same name for ' + role + ' in ' + scope,
            )
        }
      }
    }
    if (!('scope' in change) || change.scope === '*') validate('*', [])
    for (const repo of repos) {
      if (!applies(repo) || !needsSnapshot(repo)) continue
      const snapshot = snapshots.get(repo.id)
      const original = projects.find((p) => p.id === repo.id)
      if (
        !snapshot ||
        !original ||
        original.name !== repo.name ||
        original.baseBranch !== repo.baseBranch
      )
        throw new ActionRefused('Repository changed. Reload before saving.')
      validate(repo.name, snapshot)
    }
    await tx
      .insert(setting)
      .values({ key: SKILL_KEY, value })
      .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: new Date() } })
    for (const repo of repos.filter((r) => isFactoryRepository(r.name))) {
      if ('scope' in change && change.scope !== '*' && change.scope !== repo.name) continue
      const [locked] = await tx
        .select({
          name: repository.fullName,
          baseBranch: repository.baseBranch,
          enabled: repository.enabled,
        })
        .from(repository)
        .where(eq(repository.id, repo.id))
        .for('update')
      if (
        !locked ||
        locked.name !== repo.name ||
        locked.baseBranch !== repo.baseBranch ||
        locked.enabled !== repo.enabled
      )
        throw new ActionRefused('Repository changed. Reload before saving.')
      // Even a disabled factory must not activate an older pending global proposal.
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
      if (!applies(repo)) continue
      const evaluationCheckout = snapshots.get(repo.id)
      if (!evaluationCheckout) throw new ActionRefused('Repository changed. Reload before saving.')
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
