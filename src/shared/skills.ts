export const skillRoles = ['builder', 'reviewer', 'planner', 'merger', 'security'] as const
export type SkillRole = (typeof skillRoles)[number]
export const skillRoots = ['.claude/skills', '.agents/skills', '.codex/skills', '.loopzero/skills']
// Registered directories can overlap. Neither a directory nor a manifest path
// can contain an empty component, so a double slash preserves their boundary.
export const skillIdPrefix = (source: string) =>
  source + (source.startsWith('checkout:') || source === 'factory' ? '/' : '//')

export type SkillOrigin = { name: string; source: string; commit: string | null }
export type SkillBundle = SkillOrigin & {
  id: string
  files: Record<string, string>
  executables?: string[]
  hookExecutables?: string[]
  builtin?: SkillRole
  checkout?: boolean
  refused?: boolean
  hooks?: string
  hookFiles?: Record<string, string>
}
export type SourceSpec = { repository: string; ref: string; path: string; allowHooks: boolean }
export type SkillSource = SourceSpec & { commit: string; skills: SkillBundle[] }
export type SkillConfig = {
  /** Only on a factory revision. A task always discovers its own checkout. */
  evaluationCheckout?: SkillBundle[]
  version: number
  sources: SkillSource[]
  assignments: Record<string, Record<string, SkillRole[]>>
}
export type SkillsView = {
  version: number
  repository: string
  repositories: string[]
  sources: (Omit<SkillSource, 'skills'> & { latest: string | null })[]
  entries: (SkillOrigin & {
    id: string
    global: SkillRole[]
    override?: SkillRole[]
    active: SkillRole[]
    conflicts?: SkillRole[]
    activeName?: string
    activeCommit?: string | null
    previousOnly?: boolean
    refused?: boolean
  })[]
  evaluation?: import('./repository-configuration').Revision['state']
  checkoutUnavailable: boolean
}
