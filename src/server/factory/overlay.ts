import { isDeepStrictEqual as equal } from 'node:util'
import { z } from 'zod'
import { skillNames, type Overlay } from '../../shared/overlay'
import { roles, type Instructions } from '../../shared/repository-configuration'
import { MAX_RUN_MINUTES, MIN_RUN_MINUTES } from '../../shared/panel'
import type { repository } from '../db/schema'
import { checksSchema } from '../panel/repository-schema'
import { supplement } from './role-instructions'
import { DEFAULT_CHECKS } from './evidence'
import { CHANGESET_CHECK } from './changesets'

export type Project = typeof repository.$inferSelect

const patch = z.strictObject({
  checks: checksSchema.optional(),
  addChecks: checksSchema.min(1).optional(),
  fixes: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
  instructions: z
    .partialRecord(
      z.enum(roles),
      z
        .string()
        .trim()
        .min(1)
        .max(8000)
        .refine((text) => !text.includes('\0')),
    )
    .optional(),
  skills: z.array(z.enum(skillNames)).max(skillNames.length).optional(),
  costLimitUsd: z.number().positive().optional(),
  runLimitMinutes: z.number().int().min(MIN_RUN_MINUTES).max(MAX_RUN_MINUTES).optional(),
  egress: z.array(z.string().toLowerCase().max(253)).max(50).optional(),
})

export function currentOverlay(repo: Project, instructions: Instructions): Overlay {
  const o = repo.overlay
  return {
    checks: [...(repo.checks?.length ? repo.checks : DEFAULT_CHECKS), ...(o.checks ?? [])],
    fixes: o.fixes ?? repo.fixes,
    skills: o.skills ?? [...skillNames],
    instructions: supplement(instructions, o.instructions),
    runLimitMinutes: o.runLimitMinutes ?? repo.runLimitMinutes ?? undefined,
    costLimitUsd: o.costLimitUsd,
    egress: [
      ...new Set([
        ...repo.egress,
        ...(o.egress ?? []).filter((d) => repo.approvedRecipeEgress.includes(d)),
      ]),
    ],
  }
}

/** A closed set of changes. Never pass arbitrary proposal fields to the repository writer. */
export function adjusted(repo: Project, change: Record<string, unknown>): Overlay | string {
  const parsed = patch.safeParse(change)
  if (!parsed.success) return 'Unsupported adjustment. Gates and reviews cannot be changed.'
  const { checks, addChecks, instructions, egress, ...rest } = parsed.data
  const next = { ...repo.overlay, ...rest }
  if (checks && addChecks) return 'Choose one check operation.'
  if (checks) {
    const existing = currentOverlay(repo, {}).checks!
    if (!existing.every((c, i) => equal(c, checks[i])))
      return 'Cannot remove, reorder or weaken an existing check.'
    next.checks = [...(repo.overlay.checks ?? []), ...checks.slice(existing.length)]
  }
  if (addChecks) next.checks = [...(repo.overlay.checks ?? []), ...addChecks]
  if (next.checks?.some((c) => c.name === CHANGESET_CHECK))
    return 'The mandatory changeset check is reserved.'
  if (egress) {
    if (egress.some((d) => !repo.egress.includes(d) && !repo.approvedRecipeEgress.includes(d)))
      return 'Egress exceeds the approved recipe.'
    next.egress = egress.filter((d) => !repo.egress.includes(d))
  }
  if (instructions) next.instructions = supplement(repo.overlay.instructions ?? {}, instructions)
  if (equal(next, repo.overlay)) return 'The adjustment changes nothing.'
  return next
}

/** Undo just the fields changed by this adjustment. Never overwrite a subsequent edit. */
export function reverse(current: Overlay, previous: Overlay, next: Overlay): Overlay | string {
  const result = { ...current }
  for (const key of Object.keys(next) as (keyof Overlay)[]) {
    if (equal(previous[key], next[key])) continue
    if (key === 'instructions') {
      const instructions = { ...current.instructions }
      for (const role of roles) {
        const prior = previous.instructions?.[role]
        const applied = next.instructions?.[role]
        if (prior === applied) continue
        if (instructions[role] !== applied)
          return 'A later instruction conflicts with undoing ' + role
        if (prior === undefined) delete instructions[role]
        else instructions[role] = prior
      }
      if (Object.keys(instructions).length) result.instructions = instructions
      else delete result.instructions
      continue
    }
    if (key === 'checks') {
      const added = next.checks!.slice(previous.checks?.length ?? 0)
      if (!added.every((check) => current.checks?.some((c) => equal(c, check))))
        return 'An added check changed.'
      const retained = current.checks?.filter((c) => !added.some((check) => equal(c, check)))
      if (retained?.length) result.checks = retained
      else delete result.checks
      continue
    }
    if (!equal(current[key], next[key])) return 'A later change conflicts with undoing ' + key
    if (previous[key] === undefined) delete result[key]
    else Object.assign(result, { [key]: previous[key] })
  }
  return result
}

export function checkBudget(cost: number, limit?: number) {
  if (limit !== undefined && cost >= limit)
    throw new Error('Task cost limit reached ($' + limit + ').')
}
