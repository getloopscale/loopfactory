// The gate of a trace destination that answered with its rate limit (`rate-limit.ts`, #1906), kept in `setting` so
// every process of the factory, the main one and each worker, reads the same one.
import { and, eq, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { setting } from '../db/schema'

import { admitExport, gateAfter, parseGate, type Admitted, type TraceGate } from './rate-limit'

export const TRACE_LIMIT_KEY = 'trace.rate_limit'

async function readRaw(db: Database): Promise<string | undefined> {
  const [row] = await db.select().from(setting).where(eq(setting.key, TRACE_LIMIT_KEY))
  return row?.value
}

/** The gate stored, of any destination, or nothing. */
export async function readGate(db: Database): Promise<TraceGate | null> {
  return parseGate(await readRaw(db))
}

/** Closes the destination's gate for `waitMs` from `now`, never shortening one in force, and returns its end. */
export async function closeGate(
  db: Database,
  destination: string,
  waitMs: number,
  now = new Date(),
): Promise<Date> {
  // Exports refused moments apart write one after the other: the read and the write are one transaction under a
  // lock, so none starts from a gate another is about to replace.
  const gate = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${TRACE_LIMIT_KEY}))`)
    const next = gateAfter(await readGate(tx as unknown as Database), destination, waitMs, now)
    const value = JSON.stringify(next)
    await tx
      .insert(setting)
      .values({ key: TRACE_LIMIT_KEY, value, updatedAt: now })
      .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
    return next
  })
  console.log(JSON.stringify({ event: 'trace_rate_limited', ...gate }))
  return new Date(gate.until)
}

/** Ends the destination's gate once it accepted an export. A gate of another destination is left alone. */
export async function openGate(db: Database, destination: string): Promise<void> {
  const ended = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${TRACE_LIMIT_KEY}))`)
    const gate = await readGate(tx as unknown as Database)
    if (gate?.destination !== destination) return null
    await tx.delete(setting).where(eq(setting.key, TRACE_LIMIT_KEY))
    return gate
  })
  if (ended) console.log(JSON.stringify({ event: 'trace_rate_limit_ended', ...ended }))
}

/**
 * Whether an export to `destination` may send now. Once a gate ended, one export claims the probe by moving the
 * gate's end `PROBE_GAP_MS` further, in one statement guarded by the value it read: of the exports that ask at once,
 * one wins and sends, and every other one waits for the new end.
 */
export async function admitTrace(
  db: Database,
  destination: string,
  now = new Date(),
): Promise<Admitted> {
  const raw = await readRaw(db)
  const admission = admitExport(parseGate(raw), destination, now)
  if (admission.kind === 'go') return { kind: 'go', probe: false }
  if (admission.kind === 'wait') return admission
  const claimed = await db
    .update(setting)
    .set({ value: JSON.stringify(admission.next), updatedAt: now })
    .where(and(eq(setting.key, TRACE_LIMIT_KEY), eq(setting.value, raw!)))
    .returning({ key: setting.key })
  if (claimed.length > 0) return { kind: 'go', probe: true }
  // Another export claimed the probe, or closed the gate again: wait for what it left.
  const after = admitExport(await readGate(db), destination, now)
  if (after.kind === 'go') return { kind: 'go', probe: false }
  return after.kind === 'wait' ? after : { kind: 'wait', until: new Date(after.next.until) }
}
