import type { Instructions, roles } from './repository-configuration'
import type { SkillRole } from './skills'

export type OverlayChange =
  | { kind: 'instruction'; role: (typeof roles)[number]; text: string }
  | { kind: 'addCheck'; name: string; command: string }
  | { kind: 'enableSkill'; id: string; role: SkillRole }
  | { kind: 'runLimitMinutes' | 'costLimitUsd'; value: number }
  | {
      kind: 'removeCheck' | 'replaceCheck' | 'loosenGate' | 'disableReview' | 'egress'
      target: string
    }

export type Measures = {
  tasks: number[]
  autonomous: number
  sentBack: number
  red: number
  costUsd: number | null
}
export type Adjustment = {
  id: number
  proposer: 'person' | 'specialist'
  identity: string
  change: OverlayChange
  why: string
  evidence: string[]
  mode: 'trial' | 'auto'
  state: 'proposed' | 'applied' | 'kept' | 'undone' | 'refused'
  reason: string | null
  before: Measures | null
  after: Measures | null
}
export type OverlayView = {
  incomplete: boolean
  proofStatus?: 'proving' | 'failed' | 'done'
  proven: { name: string; command: string }[]
  instructions: Instructions
  checks: { name: string; command: string }[]
  fixes: string[]
  runLimitMinutes: number
  costLimitUsd?: number
  skills: { id: string; roles: SkillRole[]; eligible: boolean }[]
  history: (Adjustment & { at: string; evaluation: 'pending' | 'passed' | 'failed' | null })[]
}
