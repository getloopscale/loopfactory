import type { Pool } from 'pg'

import type { Database } from '../db'
import { inbox, inboxAlerts } from '../panel/queries'

import { boardMessages } from './board'
import type { PushConfig } from './config'
import { alertIdentity, forPerson, identityOf, newMessages, type PushMessage } from './notify'
import type { PushSender } from './send'
import { isGone } from './send'
import {
  type StoredSubscription,
  deliveredTo,
  forgetDelivered,
  listSubscriptions,
  recordDelivery,
  recordBaseline,
  stillEligible,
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
 * Each device receives its owner's new inbox or board items once. An item is the same while its identity stays in the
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
      const subscriptions = await listSubscriptions(db)
      if (subscriptions.length === 0) return result
      const deliver = async (
        sub: StoredSubscription,
        messages: PushMessage[],
        present: Set<string>,
      ) => {
        const delivered = await deliveredTo(db, sub.id)
        await forgetDelivered(
          db,
          sub.id,
          delivered.filter((id) => !present.has(id)),
        )
        const seen = new Set(delivered)
        for (const message of messages) {
          if (seen.has(message.identity)) continue
          seen.add(message.identity)
          // Another device's send may have taken long enough for this one to change hands.
          if (!(await stillEligible(db, sub, message.payload.requiresPm))) continue
          const outcome = await sender(sub, { ...message.payload, binding: sub.id })
          if (outcome.ok) {
            await recordDelivery(db, sub.id, message.identity, message.at)
            result.sent++
          } else if (isGone(outcome)) {
            await removeSubscriptionById(db, sub.id, sub.personId)
            result.removed++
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
      const owners = subscriptions.filter(({ device }) => device.personId === null)
      if (owners.length) {
        const messages = newMessages(await inbox(db), [], config.origin, await inboxAlerts(db))
        const present = new Set(messages.map((m) => m.identity))
        for (const { device } of owners) await deliver(device, messages, present)
      }
      if (subscriptions.length > owners.length) {
        const board = await boardMessages(db, config.origin)
        // A change of role limits delivery. Only leaving the board ends an item's history.
        const present = new Set(board.map((m) => m.identity))
        for (const { device, role } of subscriptions) {
          if (device.personId === null || (role !== 'pm' && role !== 'requester')) continue
          await deliver(
            device,
            forPerson(board, device.personId, role === 'pm' && device.allRequests),
            present,
          )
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

/** A device that just subscribed holds what the inbox has now as already told: it hears only what is new. */
export async function baselineSubscription(db: Database, subscriptionId: number): Promise<void> {
  for (const item of await inbox(db)) {
    await recordDelivery(db, subscriptionId, identityOf(item), item.at)
  }
  for (const alert of await inboxAlerts(db)) {
    await recordDelivery(db, subscriptionId, alertIdentity(alert), alert.since)
  }
}

export async function baselineDevice(db: Database, sub: StoredSubscription) {
  if (sub.personId === null) return baselineSubscription(db, sub.id)
  const messages = forPerson(await boardMessages(db, ''), sub.personId, sub.allRequests)
  await recordBaseline(db, sub.id, messages)
}

const NOT_CONFIGURED = { configured: false } as const

/** The message a test sends: the product's name, and a link back to the panel. */
export const testMessage = (origin: string) => ({
  title: 'LoopFactory',
  body: 'Notifications are on for this device.',
  url: origin,
  tag: 'push-test',
})

/** A test message to every owner device, now. A gone endpoint is deleted, as in a pass. */
export async function sendTest(
  deps: Pick<PushPassDeps, 'db' | 'config' | 'sender'>,
): Promise<{ configured: boolean; sent: number; failed: number; removed: number }> {
  const { db, config, sender } = deps
  if (!config) return { ...NOT_CONFIGURED, sent: 0, failed: 0, removed: 0 }
  const out = { configured: true, sent: 0, failed: 0, removed: 0 }
  for (const { device: sub } of await listSubscriptions(db)) {
    if (sub.personId !== null || !(await stillEligible(db, sub))) continue
    const outcome = await sender(sub, { ...testMessage(config.origin), binding: sub.id })
    if (outcome.ok) out.sent++
    else if (isGone(outcome)) {
      await removeSubscriptionById(db, sub.id, sub.personId)
      out.removed++
    } else out.failed++
  }
  return out
}
