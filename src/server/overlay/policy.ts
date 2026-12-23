import { isDeepStrictEqual as same } from 'node:util'
import { z } from 'zod'
import {
  EMPTY_EXTRAS,
  OVERLAY_ROLES,
  PROJECT_SKILLS,
  type Overlay,
  type Proposal,
} from '../../shared/overlay'
import { MAX_RUN_MINUTES, MIN_RUN_MINUTES } from '../../shared/panel'
import type { repository } from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { DEFAULT_CHECKS } from '../factory/evidence'

export type Project = typeof repository.$inferSelect
export function current(row: Project): Overlay {
  return {
    checks: row.checks,
    fixes: row.fixes,
    runLimitMinutes: row.runLimitMinutes,
    ...(row.overlay ?? EMPTY_EXTRAS),
  }
}

const command = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((value) => !/[\r\n]/.test(value) && !value.includes('\0'))
const added = z
  .array(z.strictObject({ name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,30}$/), command }))
  .max(8)
const allowed = z.strictObject({
  instructions: z
    .partialRecord(z.enum(OVERLAY_ROLES), z.string().trim().min(1).max(4000))
    .optional(),
  skills: z.array(z.enum(PROJECT_SKILLS)).max(PROJECT_SKILLS.length).optional(),
  fixes: z.array(command).max(8).optional(),
  extraChecks: added.optional(),
  runLimitMinutes: z.number().int().min(MIN_RUN_MINUTES).max(MAX_RUN_MINUTES).optional(),
  costLimitUsd: z.number().positive().finite().optional(),
})

export function needsEvaluation(name: string, change: Proposal['change']) {
  return isFactoryRepository(name) && ('instructions' in change || 'skills' in change)
}

// The configured checks are protected even when the owner applies a proposal.
export function adjust(
  before: Overlay,
  change: Proposal['change'],
  authority: 'automatic' | 'owner' = 'automatic',
): Overlay | string {
  const patch = { ...change }
  const base = before.checks?.length ? before.checks : DEFAULT_CHECKS
  const checks = [...base, ...before.extraChecks]
  if ('checks' in patch) {
    if (
      !Array.isArray(patch.checks) ||
      !same(patch.checks.slice(0, checks.length), checks) ||
      'extraChecks' in patch
    )
      return 'An adjustment cannot remove or change a check'
    patch.extraChecks = [...before.extraChecks, ...patch.checks.slice(checks.length)]
    delete patch.checks
  }
  if ('egress' in patch) return 'Only the owner can edit egress or approve recipe domains'
  const parsed = allowed.safeParse(patch)
  if (!parsed.success) return 'Invalid adjustment or protected gate or review setting'
  const p = parsed.data
  if (p.extraChecks && !same(p.extraChecks.slice(0, before.extraChecks.length), before.extraChecks))
    return 'An adjustment cannot remove or change a check'
  if (authority === 'automatic') {
    if (p.fixes && !same(p.fixes.slice(0, before.fixes.length), before.fixes))
      return 'Only the owner can remove or replace commands in fixes'
    for (const key of ['runLimitMinutes', 'costLimitUsd'] as const) {
      const limit = before[key]
      if (limit !== null && p[key] !== undefined && p[key] < limit)
        return 'Only the owner can lower ' + key
    }
  }
  const names = [...base, ...(p.extraChecks ?? before.extraChecks)].map((c) => c.name)
  if (new Set(names).size !== names.length || names.includes('changeset'))
    return 'Duplicate or reserved check name'
  const after = {
    ...before,
    ...p,
    instructions: { ...before.instructions, ...p.instructions },
    skills: [...new Set(p.skills ?? before.skills)],
  }
  return same(before, after) ? 'The adjustment changes nothing' : after
}

type Edit = { before: Overlay; after: Overlay; state: string }

// History is in application order. For each affected field, replay only the
// surviving writes. Snapshots remain the audit of what actually happened.
export function reverse(
  now: Overlay,
  before: Overlay,
  after: Overlay,
  earlier: Edit[] = [],
  later: Edit[] = [],
) {
  const conflicts: string[] = []
  const restored = structuredClone(now)
  function restore<T>(name: string, read: (value: Overlay) => T, write: (value: T) => void) {
    if (same(read(before), read(after))) return
    const changed = (edit: Edit) => !same(read(edit.before), read(edit.after))
    if (
      !same(read(now), read(after)) ||
      later.some((edit) => edit.state !== 'undone' && changed(edit))
    ) {
      conflicts.push(name)
      return
    }
    const writes = earlier.filter(changed)
    const previous = writes
      .slice()
      .reverse()
      .find((edit) => edit.state !== 'undone')
    write(read(previous?.after ?? writes[0]?.before ?? before))
  }
  for (const key of Object.keys(before) as (keyof Overlay)[]) {
    if (key !== 'instructions')
      restore(
        key,
        (value) => value[key],
        (value) => Object.assign(restored, { [key]: value }),
      )
  }
  for (const role of OVERLAY_ROLES) {
    restore(
      role,
      (value) => value.instructions[role],
      (value) => {
        if (value === undefined) delete restored.instructions[role]
        else restored.instructions[role] = value
      },
    )
  }
  return { restored, conflicts }
}
