import { eq, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt, type TaskStage } from '../db/schema'

import { BUSY_STAGES } from './decide'

/** A deploying row holds new runs. Existing runs drain in the transient unit. */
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

/** Serialize the short gate and selection across cron processes without holding up task starts. */
export async function takePass(tx: Database) {
  const result = await tx.execute<{ taken: boolean }>(
    sql`select pg_try_advisory_xact_lock(1306) as taken`,
  )
  return result.rows[0].taken
}

export async function admitDeploy(tx: Database) {
  await tx.execute(sql`select pg_advisory_xact_lock(${DEPLOY_LOCK})`)
}
