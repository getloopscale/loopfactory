export const OVERLAY_ROLES = ['builder', 'planner', 'merger'] as const
export type OverlayRole = (typeof OVERLAY_ROLES)[number]
export const PROJECT_SKILLS = ['builder', 'planner'] as const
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
  settlement?: { state: 'kept' | 'undone'; reason: string; at: string }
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

// Align the decimal representations the harness and PostgreSQL supplied, including
// scientific notation. Convert back to a number only after summing (or averaging).
export function sumUsd(charges: readonly number[], divisor = 1): number {
  let units = 0n
  let scale = 0
  for (const charge of charges) {
    const [amount, exponent = '0'] = String(charge).split('e')
    const [whole, fraction = ''] = amount.split('.')
    const places = fraction.length - Number(exponent)
    if (places > scale) {
      units *= 10n ** BigInt(places - scale)
      scale = places
    }
    units += BigInt(whole + fraction) * 10n ** BigInt(scale - places)
  }
  if (divisor !== 1) {
    // Keep more significant digits than a Number can represent for a recurring mean.
    units = (units * 10n ** 20n) / BigInt(divisor)
    scale += 20
  }
  return Number(units + 'e-' + scale)
}
