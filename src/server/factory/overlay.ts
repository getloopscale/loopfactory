import { CHANGESET_CHECK, CHANGESET_CHECK_PATH } from './changesets'
import { DEFAULT_CHECKS, type CheckSpec } from './evidence'
import { z } from 'zod'
import { MIN_RUN_MINUTES, MAX_RUN_MINUTES } from '../../shared/panel'
import { roles, type Instructions } from '../../shared/repository-configuration'
import type { AdjustmentChange, Proposal, Skill } from '../../shared/repository-overlay'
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
  evidence: z
    .strictObject({ tasks: ids, findings: ids })
    .refine(
      (e) => e.tasks.length + e.findings.length > 0,
      'Identify a task or finding that prompted the change.',
    ),
  change: z.discriminatedUnion(
    'kind',
    [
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
      z.strictObject({ kind: z.literal('skill'), role: z.enum(skills), enabled: z.boolean() }),
      z.strictObject({
        kind: z.literal('runLimit'),
        minutes: z.number().int().min(MIN_RUN_MINUTES).max(MAX_RUN_MINUTES),
      }),
      z.strictObject({ kind: z.literal('costLimit'), usd: z.number().positive() }),
      // The recipe accepts longer, mixed-case names. Refuse and record those targets too.
      z.strictObject({
        kind: z.enum(['removeCheck', 'replaceCheck']),
        name: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .refine((value) => !value.includes('\0')),
      }),
      z.strictObject({ kind: z.enum(['loosenGate', 'disableReview']) }),
      z.strictObject({ kind: z.literal('egress'), domains: z.array(z.string().max(253)).max(20) }),
    ],
    {
      error: ({ input }) =>
        input && typeof input === 'object' && 'kind' in input && input.kind === 'addFix'
          ? 'addFix is not allowed. Only the owner can change fixes in repository settings.'
          : undefined,
    },
  ),
})

// A specialist's shell command requires explicit owner approval. Bind it to the exact check.
export function requiredCheckReceipt({ proposer, change }: Proposal) {
  if (change.kind !== 'addCheck' || proposer === 'person') return undefined
  return 'owner-check:' + JSON.stringify([change.name, change.command])
}

// Reserve the name checksForHead can require, even before the changed files are known.
export function reservedTestName(checks: CheckSpec[]) {
  const baseline = checks.filter(
    (c) => c.name !== CHANGESET_CHECK || !c.command.startsWith(`node ${CHANGESET_CHECK_PATH} `),
  )
  if (baseline.length !== 1 || !/^npm[ \t]+ci$/.test(baseline[0].command.trim())) return undefined
  const [test] = DEFAULT_CHECKS
  return baseline[0].name === test.name ? 'npm-test' : test.name
}

// Later gates reuse this sandbox. Only allow the shell's read-only file predicates
// with a single literal relative path, never a program or a repository script.
function checkRefusal(check: CheckSpec, integrationChecks?: CheckSpec[]) {
  if (integrationChecks?.some((c) => c.name === check.name)) return 'check_conflict'
  const path = /^test -[fds] ([a-zA-Z0-9_./-]+)$/.exec(check.command)?.[1]
  if (!path || path.split('/').some((part) => !part || part === '..')) return 'unsafe_check'
}

export function refusalReason(config: RepoConfig, change: AdjustmentChange) {
  switch (change.kind) {
    case 'removeCheck':
    case 'replaceCheck':
      return 'check_protected'
    case 'loosenGate':
      return 'gate_protected'
    case 'disableReview':
      return 'review_protected'
    case 'egress':
      return 'network_protected'
    case 'addCheck': {
      const baseline = config.checks ?? DEFAULT_CHECKS
      const checks = [...baseline, ...(config.extraChecks ?? [])]
      if (
        change.name === reservedTestName(baseline) ||
        ['install', CHANGESET_CHECK].includes(change.name) ||
        checks.some((c) => c.name === change.name)
      )
        return 'check_conflict'
      if (checks.length >= 8) return 'check_limit'
      return checkRefusal(change, config.integrationChecks)
    }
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
        if (checkRefusal(change, result.integrationChecks)) break
        result.extraChecks = [
          ...(result.extraChecks ?? []),
          { name: change.name, command: change.command },
        ]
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

/** Owner and mandatory checks always win, including when the recipe changes after application. */
export function appendChecks(baseline: CheckSpec[], extra?: CheckSpec[]) {
  if (!baseline.length || !extra?.length) return baseline
  const reserved = reservedTestName(baseline)
  const checks = [...baseline]
  for (const check of extra) {
    if (
      !checkRefusal(check) &&
      check.name !== reserved &&
      !checks.some((c) => c.name === check.name)
    )
      checks.push(check)
  }
  return checks
}

// Ignore binary floating-point noise in totals, limits and previously stored means.
// Significant digits preserve small charges even for limits below one microdollar.
export function comparableUsd(usd: number) {
  return Number(usd.toPrecision(15))
}

export function totalCost(charges: { cost: number | null }[], divisor = 1) {
  // Compensated summation keeps the low bits lost on each addition until the next one.
  let sum = 0
  let correction = 0
  for (const { cost } of charges) {
    const charge = (cost ?? 0) - correction
    const next = sum + charge
    correction = next - sum - charge
    sum = next
  }
  return comparableUsd(sum / divisor)
}
