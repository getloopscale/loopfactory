import { desc, eq, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt, type TaskStage } from '../db/schema'

import { BUSY_STAGES } from './decide'

/** Serialize claims with the start of a run. Existing runs drain in the transient unit. */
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

/** A competing pass may have claimed or finished work during the GitHub reads. */
export async function claim(
  db: Database,
  lastId: number,
  insert: (
    tx: Database,
    latest: typeof selfDeployAttempt.$inferSelect | undefined,
  ) => Promise<number | undefined>,
) {
  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database
    await tx.execute(sql`select pg_advisory_xact_lock(${DEPLOY_LOCK})`)
    const [latest] = await tx
      .select()
      .from(selfDeployAttempt)
      .orderBy(desc(selfDeployAttempt.id))
      .limit(1)
    if ((latest?.id ?? 0) !== lastId) return
    return insert(tx, latest)
  })
}
