// When the supervisor first saw each snapshot whose provider gives no creation time (E2B), kept in `setting` so
// every process of the factory, the main one and each worker, counts the same age, and a restart keeps it (#1966).
import { eq, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { setting } from '../db/schema'

export const SNAPSHOTS_SEEN_KEY = 'supervise.snapshots_seen'

/** Snapshot id to the epoch milliseconds it was first seen. */
export type SeenTimes = Record<string, number>

/**
 * Records the snapshots a listing that succeeded showed, and answers when each was first seen. Snapshots that
 * listing no longer shows are forgotten.
 */
export type SnapshotsSeen = (
  listedIds: readonly string[],
  now: number,
) => Promise<Map<string, number>>

/** The first-seen times after a listing: the earliest one any process recorded, and none for an unlisted id. */
export function mergeSeen(prev: SeenTimes, listedIds: readonly string[], now: number): SeenTimes {
  const next: SeenTimes = {}
  for (const id of listedIds) next[id] = Math.min(prev[id] ?? now, now)
  return next
}

/** A stored value read back; anything unreadable counts as nothing seen yet. */
export function parseSeen(raw: string | undefined): SeenTimes {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const seen: SeenTimes = {}
    for (const [id, at] of Object.entries(parsed)) {
      if (typeof at === 'number' && Number.isFinite(at)) seen[id] = at
    }
    return seen
  } catch {
    return {}
  }
}

/** A store in memory, for tests: pass the same one to two supervisors to have them share it. */
export function memorySnapshotsSeen(): SnapshotsSeen {
  let seen: SeenTimes = {}
  return async (ids, now) => {
    seen = mergeSeen(seen, ids, now)
    return new Map(Object.entries(seen))
  }
}

/**
 * The store every process shares. The read and the write are one transaction under a lock, so two supervisors
 * passing at once cannot replace what the other recorded.
 */
export function dbSnapshotsSeen(db: Database): SnapshotsSeen {
  return (ids, now) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SNAPSHOTS_SEEN_KEY}))`)
      const [row] = await tx.select().from(setting).where(eq(setting.key, SNAPSHOTS_SEEN_KEY))
      const next = mergeSeen(parseSeen(row?.value), ids, now)
      const value = JSON.stringify(next)
      await tx
        .insert(setting)
        .values({ key: SNAPSHOTS_SEEN_KEY, value, updatedAt: new Date(now) })
        .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: new Date(now) } })
      return new Map(Object.entries(next))
    })
}
