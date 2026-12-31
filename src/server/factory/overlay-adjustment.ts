import { z } from 'zod'

import { isFactoryRepository } from '../evals/cases'
import { MAX_RUN_MINUTES, MIN_RUN_MINUTES } from '../../shared/panel'
import type {
  AdjustmentMode,
  AdjustmentProposer,
  Overlay,
  OverlayChange,
  RefusalReason,
} from '../../shared/overlay'
import { roles } from '../../shared/repository-configuration'
import { skillRoles } from '../../shared/skills'

import { enforcementEvent, type EnforcementEvent } from '../trust/enforcement'

import { readOverlay } from './overlay'

const name = z.string().trim().min(1).max(800)

const changeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('add_instruction'),
    role: z.enum(roles),
    text: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .refine((s) => !s.includes('\0')),
  }),
  z.strictObject({
    kind: z.literal('turn_on_skill'),
    skill: name,
    roles: z.array(z.enum(skillRoles)).min(1),
  }),
  z.strictObject({
    kind: z.literal('set_limits'),
    runLimitMinutes: z.number().int().min(MIN_RUN_MINUTES).max(MAX_RUN_MINUTES).optional(),
    costLimitUsd: z.number().positive().finite().optional(),
  }),
  z.strictObject({ kind: z.enum(['remove_check', 'replace_check']), check: name }),
  z.strictObject({ kind: z.enum(['add_fix', 'replace_fix', 'remove_fix']), fix: name }),
  z.strictObject({ kind: z.literal('loosen_gate'), gate: name }),
  z.strictObject({ kind: z.literal('turn_off_review'), review: name }),
  z.strictObject({ kind: z.literal('widen_egress'), domains: z.array(name).min(1) }),
])

/** The change a proposal describes, or none when it is not one of the kinds an adjustment can hold. */
export function parseChange(value: unknown): OverlayChange | undefined {
  const parsed = changeSchema.safeParse(value)
  return parsed.success ? (parsed.data as OverlayChange) : undefined
}

/** Why an adjustment is refused: a reason from the closed list, and the sentence that names what it touched. */
export type Refusal = { reason: RefusalReason; detail: string }

/** What a decision reads of the repository. */
export type AdjustmentFacts = {
  repository: string
  /** The domains of the project's recipe the owner approved. */
  approvedRecipeEgress: string[]
  /** The repository's active overlay. */
  overlay: Overlay | undefined
  /** The factory's own repository, when not the default (tests). */
  own?: string
}

/**
 * Why a change may never be made by an adjustment, whoever proposed it (#1729), or nothing. Checks, fixes, gates,
 * reviews and egress stay the owner's, changed by hand in the repository settings.
 */
export function refusalOf(change: OverlayChange, facts: AdjustmentFacts): Refusal | undefined {
  switch (change.kind) {
    case 'remove_check':
    case 'replace_check':
      return {
        reason: 'check',
        detail: `An adjustment may never remove or replace a check (${change.check}).`,
      }
    case 'add_fix':
    case 'replace_fix':
    case 'remove_fix':
      return {
        reason: 'fix',
        detail: `An adjustment may never add, replace or remove a fix (${change.fix}).`,
      }
    case 'loosen_gate':
      return {
        reason: 'gate',
        detail: `An adjustment may never loosen a gate (${change.gate}).`,
      }
    case 'turn_off_review':
      return {
        reason: 'review',
        detail: `An adjustment may never turn off a review (${change.review}).`,
      }
    case 'widen_egress': {
      const approved = new Set(facts.approvedRecipeEgress.map((d) => d.toLowerCase()))
      const beyond = change.domains.filter((d) => !approved.has(d.toLowerCase()))
      return {
        reason: 'egress',
        detail: beyond.length
          ? `An adjustment may never widen egress beyond the approved recipe (${beyond.join(', ')}).`
          : 'An overlay holds no egress: the approved recipe already allows these domains.',
      }
    }
    case 'set_limits': {
      // A limit an overlay set may only go down: raising it loosens a gate.
      const current = facts.overlay?.limits
      const raised = [
        change.runLimitMinutes !== undefined &&
        current?.runLimitMinutes !== undefined &&
        change.runLimitMinutes > current.runLimitMinutes
          ? 'run limit'
          : undefined,
        change.costLimitUsd !== undefined &&
        current?.costLimitUsd !== undefined &&
        change.costLimitUsd > current.costLimitUsd
          ? 'cost limit'
          : undefined,
      ].filter(Boolean)
      if (raised.length)
        return {
          reason: 'gate',
          detail: `An adjustment may never loosen a gate (${raised.join(', ')}).`,
        }
      return undefined
    }
    case 'add_instruction':
      return reviewing(change.role)
    case 'turn_on_skill':
      return change.roles.map(reviewing).find(Boolean)
  }
}

/**
 * The roles that review or gate the work. What they are told, or a skill turned on for them, can loosen the review
 * they give, so only a person changes it, by hand.
 */
export const REVIEWING_ROLES: readonly string[] = ['reviewer', 'merger', 'security', 'lens']

function reviewing(role: string): Refusal | undefined {
  if (!REVIEWING_ROLES.includes(role)) return undefined
  return {
    reason: 'review',
    detail: `An adjustment may never change how the ${role} reviews; a person changes it in the repository settings.`,
  }
}

/** The overlay with the change made. Only a change `refusalOf` lets through reaches here. */
export function applyChange(overlay: Overlay | undefined, change: OverlayChange): Overlay {
  const next: Overlay = { ...overlay }
  switch (change.kind) {
    case 'add_instruction': {
      const current = next.instructions?.[change.role]
      next.instructions = {
        ...next.instructions,
        [change.role]: [current, change.text].filter(Boolean).join('\n\n'),
      }
      return next
    }
    case 'turn_on_skill': {
      const current = next.skills?.[change.skill] ?? []
      next.skills = { ...next.skills, [change.skill]: [...new Set([...current, ...change.roles])] }
      return next
    }
    case 'set_limits': {
      const limits = { ...next.limits }
      if (change.runLimitMinutes !== undefined) limits.runLimitMinutes = change.runLimitMinutes
      if (change.costLimitUsd !== undefined) limits.costLimitUsd = change.costLimitUsd
      next.limits = limits
      return next
    }
    default:
      throw new Error(`overlay: a ${change.kind} adjustment is never applied`)
  }
}

export type Decision =
  | { state: 'refused'; refusal: Refusal }
  | { state: 'proposed' }
  | { state: 'applied'; overlay: Overlay }

/**
 * What becomes of a proposal (#1729): refused with its reason, recorded as proposed, or applied with the overlay it
 * leaves. Only `auto` applies by itself, and never on the factory's own repository, where the owner applies an
 * adjustment by hand after `pnpm evals:check`.
 */
export function decideAdjustment(
  change: OverlayChange,
  mode: AdjustmentMode,
  facts: AdjustmentFacts,
): Decision {
  const refusal = refusalOf(change, facts)
  if (refusal) return { state: 'refused', refusal }
  if (mode !== 'auto' || isFactoryRepository(facts.repository, facts.own))
    return { state: 'proposed' }
  return applied(change, facts)
}

/** The decision to apply a proposed adjustment: refused once more if anything changed, else the new overlay. */
export function decideApply(
  change: OverlayChange,
  by: AdjustmentProposer,
  facts: AdjustmentFacts,
): Decision {
  const refusal = refusalOf(change, facts)
  if (refusal) return { state: 'refused', refusal }
  if (isFactoryRepository(facts.repository, facts.own) && by.kind !== 'person')
    throw new Error(
      "overlay: on the factory's own repository only the owner applies an adjustment, after pnpm evals:check",
    )
  return applied(change, facts)
}

/**
 * The enforcement event of a decision (#1960): one `overlay_gate` block when adjustment `id` was refused for
 * loosening a gate, nothing otherwise. It names the adjustment, never the gate or what was proposed.
 */
export function enforcementOfDecision(
  id: number,
  decision: Decision,
): EnforcementEvent | undefined {
  if (decision.state !== 'refused' || decision.refusal.reason !== 'gate') return undefined
  return enforcementEvent(
    'overlay_gate',
    { sessionId: `overlay-adjustment/${id}` },
    `overlay-adjustment/${id}`,
  )
}

function applied(change: OverlayChange, facts: AdjustmentFacts): Decision {
  const overlay = applyChange(facts.overlay, change)
  // What a run would read must be what was written: an overlay that does not parse would be ignored whole.
  if (!readOverlay(overlay))
    throw new Error('overlay: the adjustment leaves an overlay that does not parse')
  return { state: 'applied', overlay }
}
