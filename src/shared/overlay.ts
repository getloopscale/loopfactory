import type { Instructions } from './repository-configuration'
import type { SkillRole } from './skills'

export type Change =
  | { kind: 'instruction'; role: keyof Instructions; text: string }
  | { kind: 'addCheck'; name: string; command: string }
  | { kind: 'enableSkill'; id: string; role: SkillRole }
  | { kind: 'runLimit'; minutes: number }
  | { kind: 'costLimit'; usd: number }
  | { kind: 'removeCheck' | 'replaceCheck'; name: string }
  | { kind: 'loosenGate' | 'disableReview' | 'widenEgress'; detail: string }

export type Measures = {
  tasks: number[]
  autonomous: number
  sentBack: number
  red: number
  cost: number | null
}

export type Adjustment = {
  id: number
  proposer: 'person' | 'specialist'
  change: Change
  why: string
  evidence: { tasks: number[]; findings: number[] }
  mode: 'trial' | 'auto'
  state: 'proposed' | 'applied' | 'kept' | 'undone' | 'refused'
  reason: string | null
  before: Measures | null
  after: Measures | null
}
export type OverlayView = {
  checks: { name: string; command: string }[]
  inherited: boolean
  defaults?: { name: string; command: string }[]
  fixes: string[]
  skills: { id: string; roles: SkillRole[] }[]
  instructions: Instructions
  minutes: number | null
  usd: number | null
  history: (Adjustment & { at: string; evaluation: 'pending' | 'passed' | 'failed' | null })[]
}
