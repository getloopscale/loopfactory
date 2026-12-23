import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'

import type { Database } from '../db'
import { panelPerson } from '../db/schema'
import { inbox, inboxAlerts } from '../panel/queries'

import { requestItems } from './business'
import type { PushConfig } from './config'
import { newMessages, requestMessages, type PushMessage, type RequestItem } from './notify'
import type { PushSender } from './send'
import { isGone } from './send'
import {
  type StoredSubscription,
  deliveriesFor,
  recordSuccess,
  setRetry,
  forgetDelivered,
  listSubscriptions,
  recordDelivery,
  removeSubscriptionById,
} from './store'

const PUSH_LOCK = 'push-attention'

export type PushPassDeps = {
  db: Database
  pool: Pick<Pool, 'connect'>
  config: PushConfig | null
  sender: PushSender
  log?: (line: Record<string, unknown>) => void
}

export type PushPassResult = { sent: number; removed: number; failed: number }

/**
 * One pass: each device gets only its own new items. An item is the same while its identity stays in the
 * inbox, whatever new events its task gets; one that left and came back is sent again. A gone endpoint is deleted; any other failure is logged and tried again next pass.
 * One pass runs at a time on any process (an advisory lock), so two never send the same message.
 */
export async function pushPass(deps: PushPassDeps): Promise<PushPassResult | undefined> {
  const { db, config, sender } = deps
  const log = deps.log ?? ((line) => console.log(JSON.stringify(line)))
  const result: PushPassResult = { sent: 0, removed: 0, failed: 0 }
  if (!config) return result
  const client = await deps.pool.connect()
  let unlockFailed = false
  try {
    const taken = await client.query<{ taken: boolean }>(
      'select pg_try_advisory_lock(hashtext($1)) as taken',
      [PUSH_LOCK],
    )
    if (!taken.rows[0]?.taken) return undefined
    try {
      const subscriptions = await listSubscriptions(db, false)
      let ownerItems: PushMessage[] | undefined
      let requests: RequestItem[] | undefined
      for (const sub of subscriptions) {
        let current: PushMessage[]
        if (sub.personId === null) {
          ownerItems ??= await ownerMessages(db, config.origin)
          current = ownerItems
        } else {
          requests ??= await requestItems(db)
          current = await messagesFor(db, sub, config.origin, requests)
        }
        const rows = await deliveriesFor(db, sub.id)
        const delivered = new Map(rows.map((row) => [row.identity, row]))
        const messages = new Map(current.map((item) => [item.identity, item.at]))
        for (const row of rows) {
          if (sub.personId === null && row.retryAt && activeTest(row.identity, row.itemAt))
            messages.set(row.identity, row.itemAt.toISOString())
        }
        await forgetDelivered(
          db,
          sub.id,
          rows.filter((row) => !messages.has(row.identity)).map((row) => row.identity),
        )
        for (const [identity, at] of messages) {
          const previous = delivered.get(identity)
          if (previous && (!previous.retryAt || previous.retryAt.getTime() > Date.now())) continue
          const outcome = await sendReference(db, sender, sub, identity, at, previous?.id)
          if (!outcome) continue
          if (outcome.ok) {
            result.sent++
          } else if (isGone(outcome)) {
            result.removed += (await removeSubscriptionById(db, sub.id, sub.personId)).length
            break
          } else {
            result.failed++
            log({
              event: 'push_failed',
              subscription: sub.id,
              status: outcome.status ?? null,
              reason: outcome.reason,
            })
          }
        }
      }
      return result
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', [PUSH_LOCK]).catch(() => {
        unlockFailed = true
      })
    }
  } finally {
    // A client that may still hold the lock is destroyed, not returned to the pool.
    client.release(unlockFailed ? true : undefined)
  }
}

// A manual test can be retried like an inbox item, but has no inbox departure.
export const activeTest = (identity: string, at: Date) =>
  identity.startsWith('push-test:') && Date.now() - at.getTime() < 24 * 60 * 60_000

async function sendReference(
  db: Database,
  sender: PushSender,
  sub: StoredSubscription,
  identity: string,
  at: string,
  previous?: number,
) {
  const retryAt = new Date(Date.now() + 5 * 60_000)
  const row =
    previous === undefined
      ? await recordDelivery(db, sub.id, identity, at, retryAt)
      : (await setRetry(db, sub.id, previous, retryAt))[0]
  if (!row) return
  const result = await sender(sub, { subscriptionId: sub.id, deliveryId: row.id })
  if (result.ok) await recordSuccess(db, sub.id)
  else if (!isGone(result)) await setRetry(db, sub.id, row.id, new Date())
  return result
}

const ownerMessages = async (db: Database, origin: string) =>
  newMessages(await inbox(db), [], origin, await inboxAlerts(db))

/** Recheck the role at delivery and again when the worker redeems the reference. */
export async function messagesFor(
  db: Database,
  sub: StoredSubscription,
  origin: string,
  items?: RequestItem[],
) {
  if (sub.personId === null) return ownerMessages(db, origin)
  const [person] = await db
    .select({ role: panelPerson.role })
    .from(panelPerson)
    .where(eq(panelPerson.id, sub.personId))
  if (person?.role !== 'pm' && person?.role !== 'requester') return []
  return requestMessages(
    items ?? (await requestItems(db)),
    sub.personId,
    person.role === 'pm' && sub.allRequests,
    origin,
  )
}

/** Baseline in the claim transaction, before a pass can see the device. */
export async function baselineSubscription(db: Database, sub: StoredSubscription): Promise<void> {
  for (const item of await messagesFor(db, sub, '')) {
    await recordDelivery(db, sub.id, item.identity, item.at)
  }
}

const NOT_CONFIGURED = { configured: false } as const

/** The message a test sends: the product's name, and a link back to the panel. */
export const testMessage = (origin: string) => ({
  title: 'LoopFactory',
  body: 'Notifications are on for this device.',
  url: origin,
  tag: 'push-test',
})

/** A test message to every device, now. A gone endpoint is deleted, as in a pass. */
export async function sendTest(
  deps: Pick<PushPassDeps, 'db' | 'config' | 'sender'>,
): Promise<{ configured: boolean; sent: number; failed: number; removed: number }> {
  const { db, config, sender } = deps
  if (!config) return { ...NOT_CONFIGURED, sent: 0, failed: 0, removed: 0 }
  const out = { configured: true, sent: 0, failed: 0, removed: 0 }
  for (const sub of await listSubscriptions(db)) {
    const outcome = await sendReference(
      db,
      sender,
      sub,
      'push-test:' + crypto.randomUUID(),
      new Date().toISOString(),
    )
    if (!outcome) continue
    if (outcome.ok) out.sent++
    else if (isGone(outcome)) {
      out.removed += (await removeSubscriptionById(db, sub.id, sub.personId)).length
    } else out.failed++
  }
  return out
}
