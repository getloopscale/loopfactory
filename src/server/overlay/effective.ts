import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { Change } from '../../shared/overlay'
import type { Instructions } from '../../shared/repository-configuration'
import type { Database } from '../db'
import { agentRun, overlayAdjustment as adjustments, taskOverlay } from '../db/schema'
import type { CheckSpec } from '../factory/evidence'

export function activeRows(db: Database, repositoryId: number) {
  return db
    .select({ id: adjustments.id, change: adjustments.change, appliedAt: adjustments.appliedAt })
    .from(adjustments)
    .where(
      and(
        eq(adjustments.repositoryId, repositoryId),
        inArray(adjustments.state, ['applied', 'kept']),
      ),
    )
    .orderBy(asc(adjustments.appliedAt), asc(adjustments.id))
}

export function reservedCheck(base: CheckSpec[], name: string) {
  if (['changeset', 'install'].includes(name) || base.some((c) => c.name === name)) return true
  // checksForHead can add a mandatory test when the only check is npm ci.
  return (
    base.length === 1 &&
    /^npm[ \t]+ci$/.test(base[0].command.trim()) &&
    name === (base[0].name === 'test' ? 'npm-test' : 'test')
  )
}

export async function activeChanges(
  db: Database,
  repositoryId: number,
  taskId?: number,
  base?: CheckSpec[],
) {
  let rows = await activeRows(db, repositoryId)
  if (taskId !== undefined) {
    // The recipe or owner settings can change after approval. Refuse a
    // collision under the repository lock before recording this task's exposure.
    if (base) {
      const conflicts = rows.filter(
        ({ change }) => change.kind === 'addCheck' && reservedCheck(base, change.name),
      )
      if (conflicts.length) {
        await db
          .update(adjustments)
          .set({ state: 'refused', reason: 'reserved', decidedAt: new Date() })
          .where(
            inArray(
              adjustments.id,
              conflicts.map((row) => row.id),
            ),
          )
        rows = rows.filter((row) => !conflicts.includes(row))
      }
    }
    // Once a task has crossed configurations no later retry can make it comparable.
    await db
      .insert(taskOverlay)
      .values({ taskId, adjustmentIds: rows.map((row) => row.id) })
      .onConflictDoUpdate({
        target: taskOverlay.taskId,
        set: { adjustmentIds: null },
        setWhere: sql`${taskOverlay.adjustmentIds} <> excluded.adjustment_ids`,
      })
  }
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
