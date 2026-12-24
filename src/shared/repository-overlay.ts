import type { Instructions, roles } from './repository-configuration'

export type Skill = 'builder' | 'planner' | 'reviewer' | 'lens'
export type AdjustmentChange =
  | { kind: 'instruction'; role: (typeof roles)[number]; text: string }
  | { kind: 'addCheck'; name: string; command: string }
  | { kind: 'addFix'; command: string }
  | { kind: 'skill'; role: Skill; enabled: boolean }
  | { kind: 'runLimit'; minutes: number }
  | { kind: 'costLimit'; usd: number }
  | { kind: 'removeCheck' | 'replaceCheck'; name: string }
  | { kind: 'loosenGate' | 'disableReview' }
  | { kind: 'egress'; domains: string[] }

export type Proposal = {
  proposer: 'person' | 'specialist'
  specialist?: string
  change: AdjustmentChange
  reason: string
  evidence: { tasks: number[]; findings: number[] }
  mode: 'trial' | 'auto'
}
export type AdjustmentState = 'proposed' | 'applied' | 'kept' | 'undone' | 'refused'
export type Measures = {
  tasks: number[]
  released: number
  sentBack: number
  red: number
  cost: number | null
}
export type Adjustment = Proposal & {
  id: number
  state: AdjustmentState
  at: string
  appliedAt: string | null
  decision: string | null
  before: Measures | null
  after: Measures | null
  evaluation: 'pending' | 'passed' | 'stale' | 'unverified' | 'failed' | null
}
export type OverlayView = {
  checks: { name: string; command: string }[]
  inheritedChecks: boolean
  checksUnavailable: boolean
  fixes: string[]
  skills: Skill[]
  instructions: Instructions
  runLimitMinutes: number | null
  costLimitUsd: number | null
  history: Adjustment[]
}
