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
import { checkoutSkills, hasShellSubstitution, type SkillBundle } from './skill-source'

export type PinnedSource = SkillSource & { commit: string; bundles: SkillBundle[] }
export type Catalog = { sources: PinnedSource[]; choices: SkillChoice[] }
export async function readCatalog(db: Database): Promise<Catalog> {
  const rows = await db
    .select()
    .from(setting)
    .where(like(setting.key, 'skill:%'))
    .orderBy(setting.key)
  const catalog: Catalog = { sources: [], choices: [] }
  for (const row of rows) {
    if (row.key.startsWith('skill:source:')) {
      const source: PinnedSource = JSON.parse(row.value)
      // Older pins were saved before discovery checked for shell substitutions.
      for (const bundle of source.bundles) {
        if (!source.allowHooks && hasShellSubstitution(bundle.files['SKILL.md'])) {
          bundle.blocked = true
          bundle.files = {}
        }
      }
      catalog.sources.push(source)
    }
    if (row.key.startsWith('skill:choice:')) catalog.choices.push(JSON.parse(row.value))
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

export function enabled(
  skill: SkillInfo,
  choices: SkillChoice[],
  repository: string | null,
  role: SkillRole,
) {
  if (skill.blocked || !skill.roles.includes(role)) return false
  const choice = (repo: string | null) =>
    choices.find((c) => c.id === skill.id && c.repository === repo && c.role === role)?.enabled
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
