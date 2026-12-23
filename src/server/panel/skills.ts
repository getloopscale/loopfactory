import { eq, inArray, like } from 'drizzle-orm'
import { integrationBranch } from '../../shared/branches'
import type { SkillSource, SkillChoice, SkillsView } from '../../shared/panel'
import type { Database } from '../db'
import { repository, setting } from '../db/schema'
import {
  canonicalSkillKey,
  choiceKey,
  choicePrefix,
  sourcePrefix,
  enabled,
  factorySkills,
  normalizeChoice,
  readCatalog,
  type PinnedSource,
} from '../factory/skill-catalog'
import {
  CHECKOUT_ROOTS,
  checkoutBundles,
  registeredBundles,
  type SkillBundle,
} from '../factory/skill-source'
import type { SkillReader } from '../github/skill-source'

// Retire old mixed-case keys on edit or reset, atomically with the canonical setting.
async function save(db: Database, key: string, data: PinnedSource | SkillChoice | null) {
  const prefix = key.startsWith(sourcePrefix) ? sourcePrefix : choicePrefix
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ key: setting.key })
      .from(setting)
      .where(like(setting.key, prefix + '%'))
    const aliases = rows
      .map((row) => row.key)
      .filter((old) => old !== key && canonicalSkillKey(old) === key)
    if (!data) aliases.push(key)
    if (aliases.length) await tx.delete(setting).where(inArray(setting.key, aliases))
    if (data) {
      const value = JSON.stringify(data)
      await tx
        .insert(setting)
        .values({ key, value })
        .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: new Date() } })
    }
  })
}

export async function saveSource(db: Database, reader: SkillReader, source: SkillSource) {
  source = { ...source, repository: source.repository.toLowerCase() }
  const { repository, ref, path } = source
  const commit = await reader.resolve(repository, ref)
  const tree = await reader.files(repository, commit, [path])
  const id = repository + '/' + path
  const bundles = await registeredBundles(source, commit, tree)
  if (!bundles.length) throw new Error('No skills found at this path')
  await save(db, sourcePrefix + id, { ...source, commit, bundles })
  return { commit }
}

export async function saveChoice(db: Database, choice: SkillChoice) {
  choice = normalizeChoice(choice)
  await save(db, choiceKey(choice), choice.enabled === null ? null : choice)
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
  scope = scope?.toLowerCase() ?? null
  const repo = repos.find((r) => r.fullName.toLowerCase() === scope)
  let checkout: SkillBundle[] = []
  let checkoutUnavailable = false
  if (repo) {
    try {
      const sha = await reader.resolve(repo.fullName, integrationBranch(repo))
      checkout = await checkoutBundles(
        await reader.files(repo.fullName, sha, CHECKOUT_ROOTS, 'checkout'),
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
