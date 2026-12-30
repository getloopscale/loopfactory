import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'

import type { Database } from '../db'
import { setting } from '../db/schema'

const PREFIX = 'self-deploy:drain:'
export const workerKey = (jobId: string) => `${PREFIX}worker:${jobId}`

// systemd gives every start of a unit a distinct INVOCATION_ID, including restarts on the same port.
export const isInvocation = (id: string) => /^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id)

/**
 * The transient unit uses psql before checkout. Capture only live first deliveries still holding
 * their task, and live first deliveries of `evaluate-change` that recorded their worker (#1870).
 * Each snapshot has its own key, even if a deploy plan is run twice. Only the confirmation of a
 * worker's kill moves its rows to keys redelivery can consume.
 */
export function recordDrainSql(attemptId: number, invocations: string[]) {
  if (!Number.isSafeInteger(attemptId) || attemptId <= 0) throw new Error('Invalid deploy attempt')
  if (!invocations.length || !invocations.every(isInvocation))
    throw new Error('Invalid worker invocation')
  const pending = `${PREFIX}pending:${randomUUID()}:`
  const record = `with expired as (
    delete from setting where key like '${PREFIX}%' and updated_at < now() - interval '1 day'
  )
  insert into setting (key, value)
  select '${pending}' || w.value || ':' || j.name || ':' || t.id || ':' || t.run_job_id, '${attemptId}'
  from loopzero_jobs j join task t on t.run_job_id = j.id::text
  join setting w on w.key = '${workerKey('')}' || t.run_job_id
  where w.value in (${invocations.map((id) => `'${id}'`).join(',')})
    and j.name in ('run-task', 'resume-task') and j.attempts = 1
    and j.failed_at is null and j.locked_until > now() and t.run_job_ended_at is null
    and j.input->>'taskId' = t.id::text
  union all
  select '${pending}' || w.value || ':' || j.name || ':' || t.id || ':' || j.id, '${attemptId}'
  from loopzero_jobs j join task t on t.id::text = j.input->>'taskId'
  join setting w on w.key = '${workerKey('')}' || j.id::text
  where w.value in (${invocations.map((id) => `'${id}'`).join(',')})
    and j.name = 'evaluate-change' and j.attempts = 1
    and j.failed_at is null and j.locked_until > now() and t.stage = 'pr'
  on conflict (key) do nothing`
  const confirm = (invocation: string) => {
    if (!isInvocation(invocation) || !invocations.includes(invocation))
      throw new Error('Unknown worker invocation')
    const worker = `${pending}${invocation}:`
    return `with stopped as (
    delete from setting where key like '${worker}%' returning key, value
  )
  insert into setting (key, value)
  select '${PREFIX}' || substr(key, ${worker.length + 1}), value from stopped
  on conflict (key) do nothing`
  }
  return { record, confirm }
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

/** Records the worker a job runs in, for a job that holds no run (`evaluate-change`, #1870). */
export async function recordWorker(
  db: Pick<Database, 'insert'>,
  jobId: string | null,
  invocation = process.env.INVOCATION_ID,
): Promise<void> {
  if (!jobId || !invocation || !isInvocation(invocation)) return
  await db
    .insert(setting)
    .values({ key: workerKey(jobId), value: invocation })
    .onConflictDoUpdate({ target: setting.key, set: { value: invocation } })
}

/** Forgets the worker of a job that ended on its own, so no drain names it. */
export async function forgetWorker(db: Pick<Database, 'delete'>, jobId: string | null) {
  if (jobId) await db.delete(setting).where(eq(setting.key, workerKey(jobId)))
}
