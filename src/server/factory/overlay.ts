import { isDeepStrictEqual as equal } from 'node:util'
import { z } from 'zod'
import { skillNames, type Overlay } from '../../shared/overlay'
import { roles, type Instructions } from '../../shared/repository-configuration'
import { MAX_RUN_MINUTES, MIN_RUN_MINUTES } from '../../shared/panel'
import type { repository } from '../db/schema'
import { checksSchema } from '../panel/repository-schema'
import { supplement } from './role-instructions'
import { withRecipe, type Recipe } from './recipe'
import { DEFAULT_CHECKS, type CheckSpec } from './evidence'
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

export type Inheritance = { recipe?: Recipe; checks?: CheckSpec[] }
export type ReadInheritance = (name: string) => Promise<Inheritance>

function inherited(repo: Project, source: Inheritance) {
  const base = withRecipe(
    {
      egress: repo.egress,
      approvedRecipeEgress: repo.approvedRecipeEgress,
      checks: repo.checks?.length ? repo.checks : undefined,
    },
    source.recipe,
  )
  return { checks: base.checks ?? source.checks ?? DEFAULT_CHECKS, egress: base.egress }
}

/** A recipe can change after approval. Keep its names and run distinct additions under fresh names. */
export function composedChecks(base: CheckSpec[], additions: CheckSpec[] = []) {
  const result = [...base]
  for (const check of additions) {
    if (result.some((c) => equal(c, check))) continue
    let name = check.name
    let suffix = 1
    while (result.some((c) => c.name === name))
      name = check.name.slice(0, 22) + '-extra-' + suffix++
    result.push({ ...check, name })
  }
  return result
}

export function currentOverlay(
  repo: Project,
  instructions: Instructions,
  source: Inheritance = {},
): Overlay {
  const o = repo.overlay
  const base = inherited(repo, source)
  return {
    checks: composedChecks(base.checks, o.checks),
    fixes: o.fixes ?? repo.fixes,
    skills: o.skills ?? [...skillNames],
    instructions: supplement(instructions, o.instructions),
    runLimitMinutes: o.runLimitMinutes ?? repo.runLimitMinutes ?? undefined,
    costLimitUsd: o.costLimitUsd,
    egress: base.egress,
  }
}

/** A closed set of changes. Never pass arbitrary proposal fields to the repository writer. */
export function adjusted(
  repo: Project,
  change: Record<string, unknown>,
  source: Inheritance = {},
): Overlay | string {
  const parsed = patch.safeParse(change)
  if (!parsed.success) return 'Unsupported adjustment. Gates and reviews cannot be changed.'
  const { checks, addChecks, instructions, egress, ...rest } = parsed.data
  const effective = currentOverlay(repo, {}, source)
  if (equal(rest.fixes, effective.fixes)) delete rest.fixes
  if (rest.runLimitMinutes === effective.runLimitMinutes) delete rest.runLimitMinutes
  if (rest.skills && equal(new Set(rest.skills), new Set(effective.skills))) delete rest.skills
  const next = { ...repo.overlay, ...rest }
  if (checks && addChecks) return 'Choose one check operation.'
  if (checks) {
    const existing = effective.checks!
    if (!existing.every((c, i) => equal(c, checks[i])))
      return 'Cannot remove, reorder or weaken an existing check.'
    if (checks.length > existing.length)
      next.checks = [...(repo.overlay.checks ?? []), ...checks.slice(existing.length)]
  }
  if (addChecks) next.checks = [...(repo.overlay.checks ?? []), ...addChecks]
  if (checks || addChecks) {
    const names = new Set(effective.checks!.map((c) => c.name))
    for (const added of next.checks?.slice(repo.overlay.checks?.length ?? 0) ?? []) {
      if (names.has(added.name)) return 'A check is already named ' + added.name
      names.add(added.name)
    }
  }
  if (next.checks?.some((c) => c.name === CHANGESET_CHECK))
    return 'The mandatory changeset check is reserved.'
  // The recipe already grants every allowed domain. A proposal cannot grant it a second time.
  if (egress?.some((d) => !effective.egress!.includes(d)))
    return 'Egress exceeds the approved recipe.'
  if (instructions && Object.keys(instructions).length)
    next.instructions = supplement(repo.overlay.instructions ?? {}, instructions)
  if (equal(next, repo.overlay)) return 'The adjustment changes nothing.'
  return next
}

type Edit = { previous: Overlay; next: Overlay }
const additions = (edit: Edit) => edit.next.checks?.slice(edit.previous.checks?.length ?? 0) ?? []

/** Only the fields an adjustment wrote belong to it. Checks and roles can be undone independently. */
export function overlaps(edit: Edit, later: Edit) {
  return (Object.keys(edit.next) as (keyof Overlay)[]).some((key) => {
    if (equal(edit.previous[key], edit.next[key]) || equal(later.previous[key], later.next[key]))
      return false
    if (key === 'checks')
      return additions(edit).some((a) => additions(later).some((b) => a.name === b.name))
    if (key === 'instructions')
      return roles.some(
        (role) =>
          edit.previous.instructions?.[role] !== edit.next.instructions?.[role] &&
          later.previous.instructions?.[role] !== later.next.instructions?.[role],
      )
    return true
  })
}

/** Undo just the fields changed by this adjustment. Never overwrite a subsequent edit. */
export function reverse(
  current: Overlay,
  previous: Overlay,
  next: Overlay,
  later: Edit[] = [],
): Overlay | string {
  if (later.some((edit) => overlaps({ previous, next }, edit)))
    return 'A later adjustment conflicts with this undo.'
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
      const added = additions({ previous, next })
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
