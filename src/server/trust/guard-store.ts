// What the trust layer's guard stopped (`guard.ts`), kept in `setting` so every process of the factory, the main
// one and each worker, writes and the doctor reads the same rows. One row for the last post it blocked and one for
// the last time it was not reached; neither holds the text.
import { eq } from 'drizzle-orm'

import type { Database } from '../db'
import { setting } from '../db/schema'

import type { GuardRecord } from './guard'

export const GUARD_BLOCKED_KEY = 'trust.guard_blocked'
export const GUARD_UNREACHED_KEY = 'trust.guard_unreached'

/** The value a record is kept as: its fields, which never include the text. */
export const guardValue = (record: GuardRecord): string => JSON.stringify(record)

export async function recordGuard(db: Database, record: GuardRecord): Promise<void> {
  const key = record.outcome === 'blocked' ? GUARD_BLOCKED_KEY : GUARD_UNREACHED_KEY
  const value = guardValue(record)
  const updatedAt = new Date(record.at)
  await db
    .insert(setting)
    .values({ key, value, updatedAt })
    .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt } })
}

/** The last time the guard was not reached, or undefined when it never was. */
export async function readGuardUnreached(
  db: Database,
): Promise<{ at: string; error: string } | undefined> {
  const [row] = await db.select().from(setting).where(eq(setting.key, GUARD_UNREACHED_KEY))
  if (!row) return undefined
  try {
    const parsed = JSON.parse(row.value) as { at?: unknown; error?: unknown }
    if (typeof parsed.at === 'string' && typeof parsed.error === 'string') {
      return { at: parsed.at, error: parsed.error }
    }
  } catch {
    // A value that does not parse is no failure the doctor can name.
  }
  return undefined
}
