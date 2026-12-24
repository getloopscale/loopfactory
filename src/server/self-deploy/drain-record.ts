import { eq } from 'drizzle-orm'

import type { Database } from '../db'
import { setting } from '../db/schema'

const PREFIX = 'self-deploy:drain:'

/**
 * The transient unit uses psql before checkout. Capture only live first deliveries still holding
 * their task. A later deploy must not overwrite evidence for jobs still awaiting redelivery.
 */
export function recordDrainSql(attemptId: number): string {
  if (!Number.isSafeInteger(attemptId) || attemptId <= 0) throw new Error('Invalid deploy attempt')
  return `with expired as (
    delete from setting where key like '${PREFIX}%' and updated_at < now() - interval '1 day'
  )
  insert into setting (key, value)
  select '${PREFIX}' || j.name || ':' || t.id || ':' || t.run_job_id, '${attemptId}'
  from loopzero_jobs j join task t on t.run_job_id = j.id::text
  where j.name in ('run-task', 'resume-task') and j.attempts = 1
    and j.failed_at is null and j.locked_until > now() and t.run_job_ended_at is null
    and j.input->>'taskId' = t.id::text
  on conflict (key) do nothing`
}

/** Consume the evidence in the same transaction as the stopped run's failure. */
export async function takeDrain(
  tx: Pick<Database, 'delete'>,
  taskId: number,
  name: string,
  jobId: string,
): Promise<number | undefined> {
  const [record] = await tx
    .delete(setting)
    .where(eq(setting.key, `${PREFIX}${name}:${taskId}:${jobId}`))
    .returning({ value: setting.value })
  return record ? Number(record.value) : undefined
}
