import { z } from 'zod'
import { MIN_RUN_MINUTES, MAX_RUN_MINUTES } from '../../shared/panel'
import { roles, type Instructions } from '../../shared/repository-configuration'
import type { AdjustmentChange, Skill } from '../../shared/repository-overlay'
import type { RepoConfig } from './repo-config'

export const skills = ['builder', 'planner', 'reviewer', 'lens'] as const
const command = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((value) => !/[\r\n]/.test(value) && !value.includes('\0'))
const name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,30}$/)
const ids = z.array(z.number().int().positive()).max(100)
export const proposalSchema = z.strictObject({
  mode: z.enum(['auto', 'trial']),
  reason: z.string().trim().min(1).max(2000),
  evidence: z.strictObject({ tasks: ids, findings: ids }),
  change: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('instruction'),
      role: z.enum(roles),
      text: z
        .string()
        .trim()
        .min(1)
        .max(8000)
        .refine((value) => !value.includes('\0')),
    }),
    z.strictObject({ kind: z.literal('addCheck'), name, command }),
    z.strictObject({ kind: z.literal('addFix'), command }),
    z.strictObject({ kind: z.literal('skill'), role: z.enum(skills), enabled: z.boolean() }),
    z.strictObject({
      kind: z.literal('runLimit'),
      minutes: z.number().int().min(MIN_RUN_MINUTES).max(MAX_RUN_MINUTES),
    }),
    z.strictObject({ kind: z.literal('costLimit'), usd: z.number().positive() }),
    z.strictObject({ kind: z.enum(['removeCheck', 'replaceCheck']), name }),
    z.strictObject({ kind: z.enum(['loosenGate', 'disableReview']) }),
    z.strictObject({ kind: z.literal('egress'), domains: z.array(z.string().max(253)).max(20) }),
  ]),
})

export function refusalReason(config: RepoConfig, change: AdjustmentChange) {
  switch (change.kind) {
    case 'removeCheck':
    case 'replaceCheck':
      return 'An adjustment cannot remove or replace a check.'
    case 'loosenGate':
      return 'An adjustment cannot loosen a gate.'
    case 'disableReview':
      return 'An adjustment cannot disable review.'
    case 'egress':
      return 'Only the owner can approve recipe network access in repository settings.'
    case 'addCheck': {
      const checks = [...(config.checks ?? []), ...(config.extraChecks ?? [])]
      if (
        ['install', 'changeset', ...(!config.checks ? ['test'] : [])].includes(change.name) ||
        checks.some((c) => c.name === change.name)
      )
        return 'An adjustment cannot replace an existing check.'
      if (checks.length >= 8) return 'At most eight checks are allowed.'
      break
    }
    case 'addFix':
      if ((config.fixes?.length ?? 0) >= 8) return 'At most eight fixes are allowed.'
  }
}

export function appendInstructions(base: Instructions, additions: Instructions = {}): Instructions {
  const result = { ...base }
  for (const role of roles) {
    if (additions[role]) result[role] = [base[role], additions[role]].filter(Boolean).join('\n\n')
  }
  return result
}

/** Compose only live contributions, in application order. Undo needs no writes to the owner's settings. */
export function composeOverlay(base: RepoConfig, changes: AdjustmentChange[]): RepoConfig {
  const result = { ...base }
  for (const change of changes) {
    switch (change.kind) {
      case 'instruction':
        result.instructions = appendInstructions(result.instructions ?? {}, {
          [change.role]: change.text,
        })
        break
      case 'addCheck':
        result.extraChecks = [
          ...(result.extraChecks ?? []),
          { name: change.name, command: change.command },
        ]
        break
      case 'addFix':
        result.fixes = [...(result.fixes ?? []), change.command]
        break
      case 'skill':
        result.skills = { ...result.skills, [change.role]: change.enabled }
        break
      case 'runLimit':
        result.runLimitMs = change.minutes * 60000
        break
      case 'costLimit':
        result.costLimitUsd = change.usd
        break
    }
  }
  return result
}
export type SkillSelection = Partial<Record<Skill, boolean>>
