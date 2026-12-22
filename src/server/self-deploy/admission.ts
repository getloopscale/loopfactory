import { eq, inArray, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt, task, type TaskStage } from '../db/schema'

import { BUSY_STAGES } from './decide'

/**
 * The one exclusion between a deploy of production and the start of a run (#1188). A run that enters its first busy
 * stage takes `DEPLOY_LOCK` shared and is refused while an attempt is `deploying`; a deploy is admitted under the
 * same lock taken exclusive, only while no task is in a busy stage. Either the run's stage commits first and the
 * deploy sees it, or the deploy's row commits first and the run waits. The row stays `deploying` until the pass after
 * the deploy wrote its result, so the exclusion holds through the deploy and its rollback.
 */
const DEPLOY_LOCK = 1188

export const isBusy = (stage: TaskStage) => (BUSY_STAGES as readonly string[]).includes(stage)

/** Whether an attempt is `deploying`, read under the shared lock: for a run about to enter a busy stage. */
export async function deployingUnderSharedLock(tx: Database): Promise<boolean> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${DEPLOY_LOCK})`)
  const [row] = await tx
    .select({ id: selfDeployAttempt.id })
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.outcome, 'deploying'))
    .limit(1)
  return row !== undefined
}

export type Admission = { kind: 'admitted'; id: number } | { kind: 'busy'; tasks: number[] }

/**
 * Admits a deploy: under the exclusive lock, reads the busy tasks again and, with none, inserts the `deploying` row
 * (`insert` builds it). A second deploy is refused by the row's unique index, as `busy` with no task.
 */
export async function admitDeploy(
  db: Database,
  insert: (tx: Database) => Promise<number | undefined>,
): Promise<Admission> {
  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database
    await tx.execute(sql`select pg_advisory_xact_lock(${DEPLOY_LOCK})`)
    const busy = await tx
      .select({ id: task.id })
      .from(task)
      .where(inArray(task.stage, [...BUSY_STAGES]))
      .orderBy(task.id)
    if (busy.length > 0) return { kind: 'busy', tasks: busy.map((row) => row.id) }
    const id = await insert(tx)
    return id === undefined ? { kind: 'busy', tasks: [] } : { kind: 'admitted', id }
  })
}
