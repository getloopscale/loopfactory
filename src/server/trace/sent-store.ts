import type { Database } from '../db'
import { traceSent } from '../db/schema'

/**
 * Records that the exports of `keys` were queued to `destination` (`traceDestination`) and returns the keys it had
 * not recorded there before (#1748). Run it in the transaction that queues them, so a claim never outlives a queue
 * that was rolled back.
 */
export async function claimSent(
  db: Database,
  destination: string,
  keys: readonly string[],
): Promise<string[]> {
  if (keys.length === 0) return []
  const rows = await db
    .insert(traceSent)
    .values([...new Set(keys)].map((key) => ({ destination, key })))
    .onConflictDoNothing()
    .returning({ key: traceSent.key })
  const claimed = new Set(rows.map((r) => r.key))
  return keys.filter((k) => claimed.has(k))
}
