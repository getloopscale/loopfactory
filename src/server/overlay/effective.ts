import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { Change } from '../../shared/overlay'
import type { Instructions } from '../../shared/repository-configuration'
import type { Database } from '../db'
import { agentRun, overlayAdjustment as adjustments } from '../db/schema'
import type { CheckSpec } from '../factory/evidence'

export async function activeChanges(db: Database, repositoryId: number) {
  const rows = await db
    .select({ change: adjustments.change })
    .from(adjustments)
    .where(
      and(
        eq(adjustments.repositoryId, repositoryId),
        inArray(adjustments.state, ['applied', 'kept']),
      ),
    )
    .orderBy(asc(adjustments.appliedAt), asc(adjustments.id))
  return rows.map((row) => row.change)
}

export function instructionsFor(base: Instructions, changes: Change[] = []) {
  const result = { ...base }
  for (const change of changes)
    if (change.kind === 'instruction')
      result[change.role] = [result[change.role], change.text].filter(Boolean).join('\n\n')
  return result
}

export function checksFor(base: CheckSpec[], changes: Change[] = []) {
  const result = [...base]
  for (const change of changes)
    if (change.kind === 'addCheck' && !result.some((c) => c.name === change.name))
      result.push({ name: change.name, command: change.command })
  return result
}

export function limits(
  base: { runLimitMinutes: number | null; costLimitUsd: number | null },
  changes: Change[],
) {
  let minutes = base.runLimitMinutes
  let usd = base.costLimitUsd
  for (const change of changes) {
    if (change.kind === 'runLimit') minutes = Math.min(minutes ?? Infinity, change.minutes)
    if (change.kind === 'costLimit') usd = Math.min(usd ?? Infinity, change.usd)
  }
  return { minutes, usd }
}

/** Per-pass costs survive retries, resumes and conversations on a kept session. */
export async function costStop(db: Database, taskId: number, limit?: number) {
  if (limit === undefined) return
  const [spent] = await db
    .select({ usd: sql<number>`coalesce(sum(${agentRun.costUsd}::text::numeric),0)::float8` })
    .from(agentRun)
    .where(eq(agentRun.taskId, taskId))
  if (spent.usd >= limit) return 'Task cost limit reached ($' + limit + ')'
}
