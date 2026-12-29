import type { Instructions } from './repository-configuration'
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
