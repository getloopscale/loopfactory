export const OVERLAY_ROLES = [
  'builder',
  'planner',
  'reviewer',
  'merger',
  'security',
  'lens',
] as const
export type OverlayRole = (typeof OVERLAY_ROLES)[number]
export const PROJECT_SKILLS = ['builder', 'planner', 'reviewer'] as const
export type ProjectSkill = (typeof PROJECT_SKILLS)[number]
export type ProjectCheck = { name: string; command: string; artifacts?: string[] }
export type Extras = {
  instructions: Partial<Record<OverlayRole, string>>
  skills: ProjectSkill[]
  costLimitUsd: number | null
  extraChecks: ProjectCheck[]
}
export const EMPTY_EXTRAS: Extras = {
  instructions: {},
  skills: [],
  costLimitUsd: null,
  extraChecks: [],
}
export type Overlay = Extras & {
  checks: ProjectCheck[] | null
  fixes: string[]
  runLimitMinutes: number | null
}
export type Measures = {
  tasks: number[]
  autonomous: number
  sentBack: number
  red: number
  costUsd: number | null
  unknownCosts: number
}
export type Proposal = {
  proposer: 'person' | 'specialist'
  specialist?: string
  mode: 'auto' | 'trial'
  reason: string
  evidence: { tasks: number[]; findings: number[] }
  change: Record<string, unknown>
}
export type Adjustment = Proposal & {
  id: number
  state: 'proposed' | 'applied' | 'kept' | 'undone' | 'refused'
  createdAt: string
  appliedAt: string | null
  endedAt: string | null
  decision: string | null
  baseline: Measures | null
  measured: Measures | null
  needsEval: boolean
  evaluated: boolean
  manual: boolean
}
export type OverlayDetail = {
  current: Overlay
  history: Adjustment[]
  effectiveChecks: ProjectCheck[] | null
}

// Round each charge before adding it. Stored "real" values and live harness
// results must reach the same limit even when their binary representations differ.
export const micros = (usd: number) => Math.round(usd * 1_000_000)
export const addUsd = (usd: number, charge: number) => (micros(usd) + micros(charge)) / 1_000_000
