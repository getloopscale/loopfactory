import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { MAX_RUN_MINUTES, MIN_RUN_MINUTES } from '../../shared/panel'
import type { Overlay } from '../../shared/overlay'
import { roles, type Instructions } from '../../shared/repository-configuration'
import { skillRoles, type SkillConfig, type SkillRole } from '../../shared/skills'
import type { Database } from '../db'
import { configurationRevision as revisions } from '../db/schema'

const text = z
  .string()
  .trim()
  .min(1)
  .max(8000)
  .refine((s) => !s.includes('\0'))

const schema = z.strictObject({
  instructions: z.partialRecord(z.enum(roles), text).optional(),
  skills: z.record(z.string().min(1).max(800), z.array(z.enum(skillRoles))).optional(),
  limits: z
    .strictObject({
      runLimitMinutes: z.number().int().min(MIN_RUN_MINUTES).max(MAX_RUN_MINUTES).optional(),
      costLimitUsd: z.number().positive().finite().optional(),
    })
    .optional(),
})

/**
 * The overlay a stored value describes, or none. A value that does not parse (a key the overlay does not hold,
 * such as `checks`, or a limit out of range) is no overlay: the run goes on as the owner configured it.
 */
export function readOverlay(value: unknown): Overlay | undefined {
  if (value === undefined || value === null) return undefined
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    console.warn(`overlay: ignored a value that does not parse (${parsed.error.message})`)
    return undefined
  }
  const overlay = parsed.data as Overlay
  return overlay.instructions || overlay.skills || overlay.limits ? overlay : undefined
}

/** The active overlay of a repository, by its row's id. */
export async function loadOverlay(
  db: Database,
  repositoryId: number,
): Promise<Overlay | undefined> {
  const [row] = await db
    .select({ value: revisions.value })
    .from(revisions)
    .where(
      and(
        eq(revisions.repositoryId, repositoryId),
        eq(revisions.section, 'overlay'),
        eq(revisions.state, 'active'),
      ),
    )
  return readOverlay(row?.value)
}

/** Each role's instructions with the overlay's appended after them, never replacing them. */
export function overlaidInstructions(
  base: Instructions | undefined,
  overlay: Overlay | undefined,
): Instructions {
  if (!overlay?.instructions) return base ?? {}
  const result: Instructions = { ...base }
  for (const role of roles) {
    const extra = overlay.instructions[role]
    if (extra) result[role] = [result[role], extra].filter(Boolean).join('\n\n')
  }
  return result
}

/** The skill configuration with the overlay's skills turned on for `repo`, on top of what is already on. */
export function overlaidSkills(
  config: SkillConfig,
  repo: string,
  overlay: Overlay | undefined,
): SkillConfig {
  if (!overlay?.skills) return config
  const key = repo.toLowerCase()
  const own = { ...config.assignments[key] }
  for (const [id, added] of Object.entries(overlay.skills)) {
    // Without an assignment of its own a skill has the global one, else its default (`rolesFor`); turning
    // more on keeps that.
    const current = own[id] ?? config.assignments['*']?.[id] ?? defaultRoles(id)
    own[id] = [...new Set([...current, ...added])]
  }
  return { ...config, assignments: { ...config.assignments, [key]: own } }
}

/** The roles `rolesFor` gives a skill nobody assigned: a factory skill its own, a checkout skill the builder. */
function defaultRoles(id: string): SkillRole[] {
  const builtin = /^factory\/(.+)$/.exec(id)?.[1]
  if (builtin)
    return (skillRoles as readonly string[]).includes(builtin) ? [builtin as SkillRole] : []
  return id.startsWith('checkout:') ? ['builder'] : []
}

/** The run limit the overlay sets, in ms. */
export function overlayRunLimitMs(overlay: Overlay | undefined): number | undefined {
  const minutes = overlay?.limits?.runLimitMinutes
  return minutes ? minutes * 60_000 : undefined
}
