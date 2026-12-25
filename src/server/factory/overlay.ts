import { and, eq, inArray, sql, sum } from 'drizzle-orm'
import { z } from 'zod'
import { MAX_RUN_MINUTES, MIN_RUN_MINUTES } from '../../shared/panel'
import { roles, type Instructions } from '../../shared/repository-configuration'
import { skillRoles } from '../../shared/skills'
import type { OverlayChange } from '../../shared/overlay'
import type { Database } from '../db'
import { agentRun, overlayAdjustment as adjustments, repository } from '../db/schema'
import type { CheckSpec } from './evidence'

const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0'))
const operation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('instruction'), role: z.enum(roles), text: line(8000) }),
  z.strictObject({ kind: z.literal('addCheck'), name: line(40), command: line(600) }),
  z.strictObject({ kind: z.literal('enableSkill'), id: line(800), role: z.enum(skillRoles) }),
  z.strictObject({
    kind: z.literal('runLimitMinutes'),
    value: z.number().int().min(MIN_RUN_MINUTES).max(MAX_RUN_MINUTES),
  }),
  z.strictObject({ kind: z.literal('costLimitUsd'), value: z.number().positive().finite() }),
  z.strictObject({
    kind: z.enum(['removeCheck', 'replaceCheck', 'loosenGate', 'disableReview', 'egress']),
    target: line(600),
  }),
])
// Fail before storage, even when a forbidden command accompanies an otherwise valid operation.
export const changeSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    if (!value || typeof value !== 'object') return
    for (const key of ['addFix', 'removeFix', 'replaceFix']) {
      if (Object.hasOwn(value, key) || ('kind' in value && value.kind === key))
        ctx.addIssue({
          code: 'custom',
          message: key + ' is forbidden. Only the owner can edit fixes in repository settings.',
        })
    }
  })
  .pipe(operation)
export const proposalSchema = z.strictObject({
  repository: line(201),
  change: changeSchema,
  why: line(2000),
  evidence: z.array(line(300)).max(30),
  mode: z.enum(['trial', 'auto']),
})

export function protectedChange(change: OverlayChange) {
  switch (change.kind) {
    case 'removeCheck':
    case 'replaceCheck':
      return 'A required check cannot be removed or replaced.'
    case 'loosenGate':
      return 'An adjustment cannot loosen a gate.'
    case 'disableReview':
      return 'An adjustment cannot disable review.'
    case 'egress':
      return 'Only the owner may approve recipe egress.'
  }
}

export async function activeChanges(db: Database, name: string) {
  const rows = await db
    .select({ change: adjustments.change })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(
      and(
        sql`lower(${repository.fullName})=lower(${name})`,
        inArray(adjustments.state, ['applied', 'kept']),
      ),
    )
    .orderBy(adjustments.appliedAt, adjustments.id)
  return rows.map((row) => row.change)
}

export function supplement(base: Instructions, changes: OverlayChange[]) {
  const result = { ...base }
  for (const c of changes)
    if (c.kind === 'instruction')
      result[c.role] = [result[c.role], c.text].filter(Boolean).join('\n\n')
  return result
}

export function additionalChecks(base: CheckSpec[], changes: OverlayChange[] = []) {
  const checks = [...base]
  for (const c of changes)
    if (c.kind === 'addCheck' && !checks.some((check) => check.name === c.name))
      checks.push({ name: c.name, command: c.command })
  return checks
}
export function limits(changes: OverlayChange[], minutes?: number | null) {
  let costLimitUsd: number | undefined
  for (const change of changes) {
    if (change.kind === 'runLimitMinutes') minutes = change.value
    if (change.kind === 'costLimitUsd') costLimitUsd = change.value
  }
  return { runLimitMs: minutes ? minutes * 60_000 : undefined, costLimitUsd }
}
export function checkBudget(limit: number | undefined, spent: number) {
  if (limit !== undefined && spent >= limit)
    throw new Error('Task cost limit reached ($' + limit + ').')
}

// Add the decimal amounts reported by Postgres. SUM(real) can round 0.7 + 0.9 below 1.6.
export function recordedCost() {
  return sum(sql`${agentRun.costUsd}::text::numeric`)
}

export async function checkTaskBudget(db: Database, taskId: number, limit?: number) {
  if (limit === undefined) return
  const [total] = await db
    .select({ cost: recordedCost() })
    .from(agentRun)
    .where(eq(agentRun.taskId, taskId))
  checkBudget(limit, Number(total.cost))
}
