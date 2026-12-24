// The pause of the sandbox provider (`provider-pause.ts`), kept in `setting` so every process of the factory,
// the main one and each worker, reads the same one.
import { and, eq, sql } from 'drizzle-orm'

import { getDb, type Database } from '../db'
import { setting } from '../db/schema'

import { sandboxAccountCurrent, sandboxGeneration } from './provider-keys'
import { jobBackend } from './job-backend'
import {
  admit,
  deferSeconds,
  parsePause,
  pauseAfter,
  type Admission,
  type ProviderPause,
} from './provider-pause'

export const PROVIDER_PAUSE_KEY = 'sandbox.provider_pause'

/** Runs queued again for after a pause are spread over this, so they do not all ask at the same instant. */
export const DEFER_SPREAD_MS = 60_000

async function readRaw(db: Database): Promise<string | undefined> {
  const [row] = await db.select().from(setting).where(eq(setting.key, PROVIDER_PAUSE_KEY))
  return row?.value
}

// Keep the activation ID in storage only. Old pauses belong to the environment account.
function pauseGeneration(raw: string | undefined): string | undefined {
  if (!raw || !parsePause(raw)) return undefined
  const { generation } = JSON.parse(raw) as { generation?: unknown }
  return typeof generation === 'string' ? generation : undefined
}

/** The pause in force, or nothing. */
export async function readPause(db: Database): Promise<ProviderPause | null> {
  return parsePause(await readRaw(db))
}

/**
 * Pauses the provider when a run failed because it refused a sandbox for credit or spending, and says so in the
 * log. A refusal of the probe keeps when the pause first started.
 */
export async function pauseOnRefusal(db: Database, error: string, now = new Date()): Promise<void> {
  // Runs refused within seconds of each other write one after the other: the read and the write are one
  // transaction under a lock, so none starts from a pause another is about to replace.
  const pause = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${PROVIDER_PAUSE_KEY}))`)
    if (!sandboxAccountCurrent()) return null
    const generation = sandboxGeneration()
    const raw = await readRaw(tx as unknown as Database)
    const next = pauseAfter(
      error,
      now,
      pauseGeneration(raw) === generation ? parsePause(raw) : null,
    )
    if (!next) return null
    const value = JSON.stringify({ ...next, generation })
    await tx
      .insert(setting)
      .values({ key: PROVIDER_PAUSE_KEY, value, updatedAt: now })
      .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
    return next
  })
  if (pause) console.log(JSON.stringify({ event: 'sandbox_provider_paused', ...pause }))
}

/** Ends the pause once a sandbox started: the provider accepts again. Nothing is written when none was in force. */
export async function endPause(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${PROVIDER_PAUSE_KEY}))`)
    if (sandboxAccountCurrent()) await clearPause(tx as unknown as Database)
  })
}

async function clearPause(db: Database) {
  const ended = await db
    .delete(setting)
    .where(eq(setting.key, PROVIDER_PAUSE_KEY))
    .returning({ value: setting.value })
  if (ended.length === 0) return
  console.log(
    JSON.stringify({ event: 'sandbox_provider_resumed', ...(parsePause(ended[0].value) ?? {}) }),
  )
}

/**
 * Whether a run may start a sandbox now. Once a pause ended, one run claims the probe by moving the pause's end a
 * cool-down further, in one statement guarded by the value it read: of the runs that ask at once, one wins and
 * goes, and every other one waits for the new end.
 */
export async function admitSandbox(db: Database, now = new Date()): Promise<Admission> {
  const raw = await readRaw(db)
  const admission = admit(parsePause(raw), now)
  if (admission.kind !== 'probe' || raw === undefined) return admission
  const claimed = await db
    .update(setting)
    .set({
      value: JSON.stringify({ ...admission.next, generation: pauseGeneration(raw) }),
      updatedAt: now,
    })
    .where(and(eq(setting.key, PROVIDER_PAUSE_KEY), eq(setting.value, raw)))
    .returning({ key: setting.key })
  if (claimed.length > 0) {
    console.log(JSON.stringify({ event: 'sandbox_provider_probe', reason: admission.next.reason }))
    return { kind: 'go' }
  }
  const after = admit(await readPause(db), now)
  // Another run claimed the probe; the pause it left is in force for everyone else.
  return after.kind === 'probe'
    ? { kind: 'wait', until: new Date(after.next.until), reason: after.next.reason }
    : after
}

/**
 * The key of a job queued again for after a pause, unique to the moment it was queued. A key of the pause's end alone
 * is the key of the delivery that queues it again when that delivery was itself queued for the same end and taken a
 * moment early: the queue answers with that delivery's own row, which its acknowledgement then deletes, and the run is
 * left with no job (#1356).
 */
const pausedKey = (job: DeferredJob, until: number, now: Date) =>
  `${job.name}-${job.taskId}-paused-${until}-at-${now.getTime()}`

/** A job that starts a sandbox, as the job handler received it. */
/** `taskId` is a task's number, or a code session's id. */
export type DeferredJob = {
  name: string
  input: Record<string, unknown>
  taskId: number | string
}

export type DeferDeps = {
  enqueue: (job: {
    name: string
    input: Record<string, unknown>
    idempotencyKey: string
    delaySeconds: number
  }) => Promise<unknown>
  now?: Date
  spreadMs?: number
}

// A recovery UPDATE can finish between the admission read and the queue insert. Once the
// insert is visible, either this check sees recovery or the next recovery sees the job.
async function enqueueDeferred(
  db: Database,
  job: DeferredJob,
  deps: DeferDeps,
  until: Date,
  now: Date,
) {
  const idempotencyKey = pausedKey(job, until.getTime(), now)
  const spread = Math.floor(Math.random() * (deps.spreadMs ?? DEFER_SPREAD_MS))
  const delaySeconds = until > now ? deferSeconds(until, now, spread) : 0
  await deps.enqueue({ name: job.name, input: job.input, idempotencyKey, delaySeconds })
  if (!delaySeconds) return
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${PROVIDER_PAUSE_KEY}))`)
    const current = await readPause(tx as unknown as Database)
    if (current?.until !== until.toISOString()) {
      await tx.execute(sql`update loopzero_jobs set available_at=now()
        where name=${job.name} and idempotency_key=${idempotencyKey}
          and available_at>now() and available_at<'infinity'
          and failed_at is null and locked_until is null and attempts=0`)
    }
  })
}

/**
 * Queues the job again, with the same input, for after the pause, when the provider is paused; the caller then
 * returns without running it. The task stays where it is and spends no automatic retry.
 */
export async function deferWhilePaused(
  db: Database,
  job: DeferredJob,
  deps: DeferDeps,
): Promise<boolean> {
  const now = deps.now ?? new Date()
  const admission = await admitSandbox(db, now)
  if (admission.kind !== 'wait') return false
  await enqueueDeferred(db, job, deps, admission.until, now)
  console.log(
    JSON.stringify({
      event: 'run_deferred',
      job: job.name,
      taskId: job.taskId,
      until: admission.until.toISOString(),
      reason: admission.reason,
    }),
  )
  return true
}

/** `deferWhilePaused` for a job handler: the factory's database and LoopZero's queue. */
export function deferJobWhilePaused(job: DeferredJob): Promise<boolean> {
  return deferWhilePaused(getDb(), job, { enqueue: (queued) => jobBackend().enqueue(queued) })
}

/** A refusal still needs a replacement job even when activation already ended its pause. */
export async function deferAfterRefusal(
  db: Database,
  job: DeferredJob,
  deps: DeferDeps,
): Promise<void> {
  const now = deps.now ?? new Date()
  // Read only: claiming the probe here would hold other runs for a cool-down for a run that does not start.
  const pause = await readPause(db)
  const until = pause && Date.parse(pause.until) > now.getTime() ? new Date(pause.until) : now
  await enqueueDeferred(db, job, deps, until, now)
  console.log(
    JSON.stringify({
      event: 'run_deferred',
      job: job.name,
      taskId: job.taskId,
      until: until.toISOString(),
    }),
  )
}

/** `deferAfterRefusal` for a job handler: the factory's database and LoopZero's queue. */
export function deferJobAfterRefusal(job: DeferredJob): Promise<void> {
  return deferAfterRefusal(getDb(), job, { enqueue: (queued) => jobBackend().enqueue(queued) })
}

/** Only jobs deferred by this module can be advanced. A held job must stay held. */
export async function resumeAfterAccountChange(db: Database, replayId?: string) {
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${PROVIDER_PAUSE_KEY}))`)
  if (replayId && pauseGeneration(await readRaw(db)) === replayId) return
  await clearPause(db)
  await db.execute(sql`update loopzero_jobs set available_at = now()
    where idempotency_key ~ '-paused-[0-9]+-at-[0-9]+$'
      and available_at > now() and available_at < 'infinity'
      and failed_at is null and locked_until is null and attempts = 0`)
}
