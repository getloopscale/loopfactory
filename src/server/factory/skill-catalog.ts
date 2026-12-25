import { activeChanges } from './overlay'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, sql } from 'drizzle-orm'
import type { SandboxBackend } from 'loopzero-agents/sandbox'
import {
  skillIdPrefix,
  type SkillConfig,
  type SkillRole,
  type SkillBundle,
  type SkillOrigin,
} from '../../shared/skills'
import type { Database } from '../db'
import { setting, configurationRevision, repository } from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { pluginFiles, type CodingRole } from './agent-plugin'
import { buildCommit } from './build-identity'
import { checkoutSkills, manifestName } from './skill-source'

export const SKILL_KEY = 'skills.catalog'
export const emptyConfig = (): SkillConfig => ({ sources: [], assignments: {}, version: 0 })
// Upgrade a freshly read JSON record before it is displayed, evaluated or used.
// An old assignment shared by overlapping pins cannot identify the intended
// source. Leave both off until the owner assigns one explicitly.
export function readSkillConfig(config: SkillConfig): SkillConfig {
  const replacements = new Map<string, string | null>()
  for (const source of config.sources) {
    for (const skill of source.skills) {
      const prefix = skillIdPrefix(skill.source)
      const old = skill.id
      if (old.startsWith(prefix) || !old.startsWith(skill.source + '/')) continue
      skill.id = prefix + old.slice(skill.source.length + 1)
      replacements.set(old, replacements.has(old) ? null : skill.id)
    }
  }
  for (const assignments of Object.values(config.assignments)) {
    for (const [old, id] of replacements) {
      if (!Object.hasOwn(assignments, old)) continue
      if (id && !Object.hasOwn(assignments, id)) assignments[id] = assignments[old]
      delete assignments[old]
    }
  }
  return config
}

export async function savedSkills(db: Database): Promise<SkillConfig> {
  const [row] = await db.select().from(setting).where(eq(setting.key, SKILL_KEY))
  return row ? readSkillConfig(JSON.parse(row.value)) : emptyConfig()
}
async function baseSkills(db: Database, repo: string): Promise<SkillConfig> {
  if (!isFactoryRepository(repo)) return savedSkills(db)
  const [row] = await db
    .select({ value: configurationRevision.value })
    .from(configurationRevision)
    .innerJoin(repository, eq(repository.id, configurationRevision.repositoryId))
    .where(
      and(
        sql`lower(${repository.fullName})=lower(${repo})`,
        eq(configurationRevision.section, 'skills'),
        eq(configurationRevision.state, 'active'),
      ),
    )
  if (!row) return { ...emptyConfig(), evaluationCheckout: [] }
  const active = readSkillConfig(row.value as SkillConfig)
  // An old revision without its measured files cannot authorize a checkout assignment.
  return { ...active, evaluationCheckout: active.evaluationCheckout ?? [] }
}
export function catalog(config: SkillConfig, checkout: SkillBundle[] = []): SkillBundle[] {
  const builtin = (['builder', 'planner', 'reviewer'] as CodingRole[]).map((role) => ({
    name: role,
    builtin: role,
    id: 'factory/' + role,
    source: 'factory',
    commit: buildCommit(),
    files: { 'SKILL.md': pluginFiles(role)[`skills/${role}/SKILL.md`] },
  }))
  // Both registered pins and evaluation checkout snapshots can predate the current rules.
  function validated(skill: SkillBundle, allowHooks: boolean): SkillBundle {
    if (skill.refused) return skill
    try {
      if (manifestName(skill.files['SKILL.md'], allowHooks) === skill.name) return skill
    } catch {
      /* Keep the entry visible until the owner saves a corrected source. */
    }
    return { ...skill, refused: true, files: {} }
  }
  const registered = config.sources.flatMap((source) =>
    source.skills.map((skill) => validated(skill, source.allowHooks)),
  )
  return [...builtin, ...registered, ...checkout.map((skill) => validated(skill, false))]
}
export function rolesFor(config: SkillConfig, skill: SkillBundle, repo: string): SkillRole[] {
  return (
    config.assignments[repo.toLowerCase()]?.[skill.id] ??
    config.assignments['*']?.[skill.id] ??
    (skill.builtin ? [skill.builtin] : skill.checkout ? ['builder'] : [])
  )
}
// A later task can start on a newer commit. Only expose checkout procedures whose
// complete file set still matches the measured revision, regardless of JSONB key order.
export function measuredCheckout(config: SkillConfig, checkout: SkillBundle[]) {
  if (!config.evaluationCheckout) return checkout
  const measured = new Map(config.evaluationCheckout.map((skill) => [skill.id, skill]))
  return checkout.filter((skill) => {
    const prior = measured.get(skill.id)
    return (
      prior &&
      prior.name === skill.name &&
      !!prior.refused === !!skill.refused &&
      isDeepStrictEqual(prior.executables ?? [], skill.executables ?? []) &&
      isDeepStrictEqual(prior.files, skill.files)
    )
  })
}
export function roleSelection(
  config: SkillConfig,
  repo: string,
  role: SkillRole,
  skills: SkillBundle[],
) {
  const chosen = skills.filter(
    (skill) => !skill.refused && rolesFor(config, skill, repo).includes(role),
  )
  const groups = new Map<string, string[]>()
  for (const skill of chosen) {
    const name = skill.name.toLowerCase()
    const ids = groups.get(name) ?? []
    ids.push(skill.id)
    groups.set(name, ids)
  }
  for (const [name, ids] of groups) if (ids.length === 1) groups.delete(name)
  return { chosen, duplicates: groups }
}

export function selectSkills(
  config: SkillConfig,
  repo: string,
  role: SkillRole | 'lens',
  checkout: SkillBundle[] = [],
  trusted = true,
) {
  // Trust restricts origins, never the owner's role assignments for factory skills.
  const skills = trusted
    ? catalog(config, measuredCheckout(config, checkout))
    : catalog(emptyConfig())
  const { chosen, duplicates } = roleSelection(
    config,
    repo,
    role === 'lens' ? 'reviewer' : role,
    skills,
  )
  if (duplicates.size) throw new Error('Duplicate enabled skill name for ' + role)
  return chosen
}
export function origins(skills: SkillBundle[]): SkillOrigin[] {
  return skills.map(({ name, source, commit }) => ({ name, source, commit }))
}
export async function passSkills(
  db: Database,
  backend: SandboxBackend,
  cwd: string,
  repo: string,
  role: SkillRole | 'lens',
  trusted: boolean,
) {
  return selectSkills(
    await activeSkills(db, repo),
    repo,
    role,
    trusted ? await checkoutSkills(backend, cwd, repo) : [],
    trusted,
  )
}

/** Only enable an existing catalog entry. Sources, hook permissions and checkout trust stay with the owner. */
export function enableSkills(
  config: SkillConfig,
  repo: string,
  changes: import('../../shared/overlay').OverlayChange[],
) {
  if (!changes.some((c) => c.kind === 'enableSkill')) return config
  const scope = repo.toLowerCase()
  const entries = catalog(config)
  const assignments = { ...config.assignments[scope] }
  for (const c of changes) {
    if (c.kind !== 'enableSkill') continue
    const skill = entries.find((s) => s.id === c.id && !s.refused && !s.hooks)
    if (!skill) continue
    const current = assignments[c.id] ?? rolesFor(config, skill, repo)
    assignments[c.id] = [...new Set([...current, c.role])]
  }
  return { ...config, assignments: { ...config.assignments, [scope]: assignments } }
}

export async function activeSkills(
  db: Database,
  repo: string,
  adjustments?: import('../../shared/overlay').OverlayChange[],
) {
  const base = await baseSkills(db, repo)
  return enableSkills(base, repo, adjustments ?? (await activeChanges(db, repo)))
}
