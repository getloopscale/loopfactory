import { and, asc, eq, gte } from 'drizzle-orm'

import type { Database } from '../db'
import { ingress } from '../db/schema'
import { CATCH_UP_WINDOW_MS } from '../factory/catch-up'
import { rateGate as processGate, type RateGate } from '../github/rate-limit'

import { DEFERRED_READ, type Delivery, type RecordResult } from './record'

/** How many deferred deliveries one pass applies again: each may read an issue. */
export const REPLAY_PER_PASS = 20

export type ReplayResult = { replayed: string[]; deferred: string[]; errors: string[] }

/**
 * Applies again the deliveries recorded while GitHub's rate limit was spent (`DEFERRED_READ`, #1926), from the
 * payload they were recorded with, oldest first. `record` is `recordAndQueue`: it reads the issue as it is now and
 * takes, cancels or changes nothing as the issue says, and the deferred row is updated in its transaction. A pass
 * waits while the installation's budget is under its reserve, and one that GitHub refuses again stays deferred.
 */
export async function replayDeferred(deps: {
  db: Database
  record: (delivery: Delivery) => Promise<RecordResult>
  gate?: RateGate
  now?: () => Date
  limit?: number
}): Promise<ReplayResult> {
  const result: ReplayResult = { replayed: [], deferred: [], errors: [] }
  if ((deps.gate ?? processGate).waitUntil('installation:core')) return result
  const now = (deps.now ?? (() => new Date()))().getTime()
  const rows = await deps.db
    .select({ deliveryId: ingress.deliveryId, event: ingress.event, payload: ingress.payload })
    .from(ingress)
    .where(
      and(
        eq(ingress.code, DEFERRED_READ),
        gte(ingress.receivedAt, new Date(now - CATCH_UP_WINDOW_MS)),
      ),
    )
    .orderBy(asc(ingress.id))
    .limit(deps.limit ?? REPLAY_PER_PASS)
  for (const row of rows) {
    try {
      const done = await deps.record(row)
      if (done.status === 'ignored' && done.code === DEFERRED_READ) {
        result.deferred.push(row.deliveryId)
        // GitHub still refuses: the rest waits for a later pass too.
        break
      }
      result.replayed.push(row.deliveryId)
    } catch (error) {
      // One delivery that fails must not hold back the ones after it; it stays deferred.
      result.errors.push(
        `${row.deliveryId}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return result
}
