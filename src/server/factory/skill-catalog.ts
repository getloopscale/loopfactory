import { like } from 'drizzle-orm'
import type { SandboxBackend } from 'loopzero-agents/sandbox'
import type {
  SkillChoice,
  SkillInfo,
  SkillReceipt,
  SkillRole,
  SkillSource,
} from '../../shared/panel'
import type { Database } from '../db'
import { setting } from '../db/schema'
import { builtinSkill } from './agent-plugin'
import { buildCommit } from './build-identity'
import {
  checkoutSkills,
  hasShellSubstitution,
  skillIdentity,
  type SkillBundle,
} from './skill-source'

export type PinnedSource = SkillSource & { commit: string; bundles: SkillBundle[] }
export type Catalog = { sources: PinnedSource[]; choices: SkillChoice[] }
export const sourcePrefix = 'skill:source:'
export const choicePrefix = 'skill:choice:'

export function choiceKey({
  repository,
  id,
  role,
}: Pick<SkillChoice, 'repository' | 'id' | 'role'>) {
  return choicePrefix + JSON.stringify([repository?.toLowerCase() ?? null, skillIdentity(id), role])
}

export function canonicalSkillKey(key: string) {
  if (key.startsWith(sourcePrefix))
    return sourcePrefix + skillIdentity(key.slice(sourcePrefix.length))
  if (!key.startsWith(choicePrefix)) return key
  const [repository, id, role] = JSON.parse(key.slice(choicePrefix.length))
  return choiceKey({ repository, id, role })
}

export async function readCatalog(db: Database): Promise<Catalog> {
  const rows = await db
    .select()
    .from(setting)
    .where(like(setting.key, 'skill:%'))
    .orderBy(setting.updatedAt, setting.key)
  // Before repository names were normalized, two spellings could have separate settings.
  // The last edit wins. Keep catalog order stable for the evaluation fingerprint.
  const latest = new Map(rows.map((row) => [canonicalSkillKey(row.key), row.value]))
  const catalog: Catalog = { sources: [], choices: [] }
  for (const key of [...latest.keys()].sort()) {
    const value = latest.get(key)!
    if (key.startsWith(sourcePrefix)) {
      const source: PinnedSource = JSON.parse(value)
      source.repository = source.repository.toLowerCase()
      // Older pins were saved before discovery checked for shell substitutions.
      for (const bundle of source.bundles) {
        bundle.id = skillIdentity(bundle.id)
        bundle.source = skillIdentity(bundle.source)
        if (!source.allowHooks && hasShellSubstitution(bundle.files['SKILL.md'])) {
          bundle.blocked = true
          bundle.files = {}
        }
      }
      catalog.sources.push(source)
    }
    if (key.startsWith(choicePrefix)) {
      const choice: SkillChoice = JSON.parse(value)
      catalog.choices.push(normalizeChoice(choice))
    }
  }
  return catalog
}

export function factorySkills(): SkillBundle[] {
  return (['builder', 'reviewer', 'planner'] as const).map((role) => ({
    id: 'factory:' + role,
    name: role,
    origin: 'factory',
    source: 'factory',
    commit: buildCommit(),
    roles: [role],
    files: { 'SKILL.md': builtinSkill(role) },
  }))
}

export function normalizeChoice(choice: SkillChoice): SkillChoice {
  return {
    ...choice,
    repository: choice.repository?.toLowerCase() ?? null,
    id: skillIdentity(choice.id),
  }
}

export function enabled(
  skill: SkillInfo,
  choices: SkillChoice[],
  repository: string | null,
  role: SkillRole,
) {
  if (skill.blocked || !skill.roles.includes(role)) return false
  const id = skillIdentity(skill.id)
  const choice = (repo: string | null) =>
    choices.find(
      (c) =>
        c.role === role &&
        c.repository?.toLowerCase() === repo?.toLowerCase() &&
        skillIdentity(c.id) === id,
    )?.enabled
  return choice(repository) ?? choice(null) ?? skill.origin !== 'registered'
}

export function selectedSkills(
  catalog: Catalog,
  checkout: SkillBundle[],
  repository: string,
  role: SkillRole,
  trusted: boolean,
  scope: (skill: SkillBundle) => string = () => repository,
) {
  const all = factorySkills()
  if (trusted) all.push(...catalog.sources.flatMap((s) => s.bundles), ...checkout)
  const selected = all.filter((skill) => enabled(skill, catalog.choices, scope(skill), role))
  const names = new Set<string>()
  for (const skill of selected) {
    if (names.has(skill.name))
      throw new Error('Multiple enabled skills named ' + skill.name + ' for ' + role)
    names.add(skill.name)
  }
  return selected
}

export function receipts(skills: SkillBundle[], harness?: string): SkillReceipt[] {
  // LoopCode has no installation step for these skills.
  if (harness === 'loopcode') return []
  return skills.map(({ name, source, commit }) => ({ name, source, commit }))
}

export async function runSkills(
  db: Database,
  backend: SandboxBackend,
  cwd: string,
  repository: string,
  trusted = true,
) {
  const checkout = trusted ? await checkoutSkills(backend, cwd, repository) : []
  return async (role: SkillRole) =>
    selectedSkills(await readCatalog(db), checkout, repository, role, trusted)
}

export async function passSkills(
  db: Database,
  backend: SandboxBackend,
  cwd: string,
  repository: string,
  role: SkillRole,
  trusted = true,
) {
  return (await runSkills(db, backend, cwd, repository, trusted))(role)
}
