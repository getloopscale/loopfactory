import { eq } from 'drizzle-orm'
import { integrationBranch } from '../../shared/branches'
import type { SkillSource, SkillChoice, SkillsView } from '../../shared/panel'
import type { Database } from '../db'
import { repository, setting } from '../db/schema'
import { enabled, factorySkills, readCatalog, type PinnedSource } from '../factory/skill-catalog'
import {
  CHECKOUT_ROOTS,
  checkoutBundles,
  registeredBundles,
  type SkillBundle,
} from '../factory/skill-source'
import type { SkillReader } from '../github/skill-source'

async function save(db: Database, key: string, data: PinnedSource | SkillChoice) {
  const value = JSON.stringify(data)
  await db
    .insert(setting)
    .values({ key, value })
    .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: new Date() } })
}

export async function saveSource(db: Database, reader: SkillReader, source: SkillSource) {
  const { repository, ref, path } = source
  const commit = await reader.resolve(repository, ref)
  const tree = await reader.files(repository, commit, [path])
  const id = repository + '/' + path
  const bundles = await registeredBundles(source, commit, tree)
  if (!bundles.length) throw new Error('No skills found at this path')
  await save(db, 'skill:source:' + id, { ...source, commit, bundles })
  return { commit }
}

export async function saveChoice(db: Database, choice: SkillChoice) {
  const key = 'skill:choice:' + JSON.stringify([choice.repository, choice.id, choice.role])
  if (choice.enabled === null) await db.delete(setting).where(eq(setting.key, key))
  else await save(db, key, choice)
  return { ok: true }
}

export async function skillsView(
  db: Database,
  reader: SkillReader,
  scope: string | null,
): Promise<SkillsView> {
  const { sources, choices } = await readCatalog(db)
  const repos = await db
    .select({ fullName: repository.fullName, baseBranch: repository.baseBranch })
    .from(repository)
    .where(eq(repository.enabled, true))
    .orderBy(repository.fullName)
  const repo = repos.find((r) => r.fullName === scope)
  let checkout: SkillBundle[] = []
  let checkoutUnavailable = false
  if (repo) {
    try {
      const sha = await reader.resolve(repo.fullName, integrationBranch(repo))
      checkout = await checkoutBundles(
        await reader.files(repo.fullName, sha, CHECKOUT_ROOTS),
        repo.fullName,
        sha,
      )
    } catch {
      checkoutUnavailable = true
    }
  }
  const all = [...factorySkills(), ...sources.flatMap((s) => s.bundles), ...checkout]
  return {
    repositories: repos.map((r) => r.fullName),
    checkoutUnavailable,
    sources: await Promise.all(
      sources.map(async ({ bundles: _bundles, ...source }) => ({
        ...source,
        latest: await reader.resolve(source.repository, source.ref).catch(() => null),
      })),
    ),
    skills: all.map(({ files: _files, ...skill }) => ({
      ...skill,
      enabled: skill.roles.filter((role) => enabled(skill, choices, scope, role)),
      overrides: choices.filter((c) => c.id === skill.id && c.repository === scope),
    })),
  }
}
