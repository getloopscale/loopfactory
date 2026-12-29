import type { Instructions, roles } from './repository-configuration'
import type { SkillRole } from './skills'

/**
 * What a run of one repository adds to the factory's own configuration (#1728). Instructions are appended
 * after the factory's and the owner's, skills are turned on, and limits can only tighten a run. Checks and
 * fixes are never part of it: they stay the owner's, in `repository.checks` and `repository.fixes`.
 */
export type Overlay = {
  instructions?: Instructions
  /** Skill id to the roles it is turned on for, in this repository. */
  skills?: Record<string, SkillRole[]>
  limits?: { runLimitMinutes?: number; costLimitUsd?: number }
}

/** Who proposed an adjustment: a person (the owner, in the panel) or a specialist, by name. */
export type AdjustmentProposer = { kind: 'person' | 'specialist'; name: string }

export const ADJUSTMENT_MODES = ['trial', 'auto'] as const
export type AdjustmentMode = (typeof ADJUSTMENT_MODES)[number]

export const ADJUSTMENT_STATES = ['proposed', 'applied', 'kept', 'undone', 'refused'] as const
export type AdjustmentState = (typeof ADJUSTMENT_STATES)[number]

/** The tasks and findings that led to an adjustment, by their ids. */
export type AdjustmentEvidence = { tasks?: number[]; findings?: number[] }

/**
 * What one adjustment changes (#1729). Only the first three can change an overlay; the others name what may never be
 * adjusted, so a proposal of one is stored as refused with its reason instead of being lost.
 */
export type OverlayChange =
  | { kind: 'add_instruction'; role: (typeof roles)[number]; text: string }
  | { kind: 'turn_on_skill'; skill: string; roles: SkillRole[] }
  | { kind: 'set_limits'; runLimitMinutes?: number; costLimitUsd?: number }
  | { kind: 'remove_check' | 'replace_check'; check: string }
  | { kind: 'add_fix' | 'replace_fix' | 'remove_fix'; fix: string }
  | { kind: 'loosen_gate'; gate: string }
  | { kind: 'turn_off_review'; review: string }
  | { kind: 'widen_egress'; domains: string[] }

/** Why an adjustment was refused, whoever proposed it. */
export const REFUSALS = ['check', 'fix', 'gate', 'review', 'egress'] as const
export type RefusalReason = (typeof REFUSALS)[number]

/**
 * What an applied adjustment is measured on (#1730), over its repository's tasks before and after it: the share
 * released with no person's decision, the share sent back, the share with a check red, and the cost per task.
 */
export const ADJUSTMENT_INDICATORS = [
  'released_without_person',
  'sent_back',
  'checks_red',
  'cost_per_task',
] as const
export type AdjustmentIndicator = (typeof ADJUSTMENT_INDICATORS)[number]

/** One side of the measure: its finished tasks and each indicator's value over them (undefined with no value). */
export type MeasureSide = {
  tasks: number
  values: Partial<Record<AdjustmentIndicator, number>>
}

/** What the last measure of an adjustment read, stored on its row with the reason it gives. */
export type AdjustmentMeasure = {
  before: MeasureSide
  after: MeasureSide
  /** The indicators that got worse; empty when none did. */
  worse: AdjustmentIndicator[]
}
