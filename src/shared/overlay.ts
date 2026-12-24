import type { Instructions } from './repository-configuration'

export const skillNames = ['builder', 'planner', 'reviewer'] as const
export type Skill = (typeof skillNames)[number]
export type OverlayCheck = { name: string; command: string; artifacts?: string[] }

/** Only the project additions. Inherited checks are resolved after reading the recipe. */
export type Overlay = {
  checks?: OverlayCheck[]
  fixes?: string[]
  instructions?: Instructions
  skills?: Skill[]
  runLimitMinutes?: number
  costLimitUsd?: number
  egress?: string[]
}
export type Measures = {
  tasks: number[]
  released: number
  sentBack: number
  red: number
  cost: number | null
}
export type Adjustment = {
  id: number
  proposer: 'person' | 'specialist'
  reason: string
  evidence: { tasks: number[]; findings: number[] }
  change: Record<string, unknown>
  mode: 'trial' | 'auto'
  state: 'proposed' | 'applied' | 'kept' | 'undone' | 'refused'
  outcome: string | null
  before: Measures | null
  after: Measures | null
  at: string
  canKeep?: boolean
  evaluation: 'pending' | 'passed' | null
}
export type OverlayView = {
  recipeUnavailable?: boolean
  current: Overlay
  inheritedChecks: boolean
  history: Adjustment[]
}
