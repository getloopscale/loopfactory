import type { Pool } from 'pg'

import type { PushSubscribeBody } from '../../shared/push'
import type { Database } from '../db'
import { inbox, inboxAlerts } from '../panel/queries'

import { pushConfig, type PushConfig } from './config'
import { alertIdentity, identityOf, newMessages } from './notify'
import { requestMessages } from './requests'
import type { PushSender } from './send'
import { isGone } from './send'
import {
  deliveredTo,
  forgetDelivered,
  listSubscriptions,
  owner,
  personSubscriptions,
  type Recipient,
  saveSubscription,
  SubscriptionMismatch,
  subscriptionStatus,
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
 * Each device receives only new items in its recipient's scope. An item is the same while its identity stays in the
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
      const owners = await listSubscriptions(db)
      const people = await personSubscriptions(db)
      const devices = [
        ...owners.map((sub) => ({ sub, allRequests: false })),
        ...people.map(({ sub, role }) => ({ sub, allRequests: role === 'pm' && sub.allRequests })),
      ]
      const ownerMessages = owners.length
        ? newMessages(await inbox(db), [], config.origin, await inboxAlerts(db))
        : []
      const requests = people.length ? await requestMessages(db, config.origin) : []
      for (const { sub, allRequests } of devices) {
        const messages =
          sub.personId === null
            ? ownerMessages
            : requests
                .filter((r) => allRequests || r.personId === sub.personId)
                .map((r) => r.message)
        const delivered = new Set(await deliveredTo(db, sub.id))
        const present = new Set(messages.map((m) => m.identity))
        await forgetDelivered(
          db,
          sub.id,
          [...delivered].filter((id) => !present.has(id)),
        )
        for (const message of messages) {
          if (delivered.has(message.identity)) continue
          // Earlier network calls may have outlasted a role change or endpoint transfer.
          const current = await subscriptionStatus(
            db,
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            sub.personId,
          )
          if (current.id === null || current.id !== sub.id || current.allRequests !== allRequests)
            break
          const outcome = await sender(sub, {
            ...message.payload,
            subscriptionId: sub.id,
            allRequests,
          })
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
export async function baselineSubscription(
  db: Database,
  subscriptionId: number,
  recipient: Recipient = owner,
): Promise<void> {
  if (recipient.personId !== null) {
    for (const { personId, message } of await requestMessages(db, '')) {
      if (recipient.allRequests || personId === recipient.personId)
        await recordDelivery(db, subscriptionId, message.identity, message.at)
    }
    return
  }
  for (const item of await inbox(db)) {
    await recordDelivery(db, subscriptionId, identityOf(item), item.at)
  }
  for (const alert of await inboxAlerts(db)) {
    await recordDelivery(db, subscriptionId, alertIdentity(alert), alert.since)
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

/** A test message to every owner device, now. A gone endpoint is deleted, as in a pass. */
export async function sendTest(
  deps: Pick<PushPassDeps, 'db' | 'config' | 'sender'>,
): Promise<{ configured: boolean; sent: number; failed: number; removed: number }> {
  const { db, config, sender } = deps
  if (!config) return { ...NOT_CONFIGURED, sent: 0, failed: 0, removed: 0 }
  const out = { configured: true, sent: 0, failed: 0, removed: 0 }
  for (const sub of await listSubscriptions(db)) {
    const outcome = await sender(sub, { ...testMessage(config.origin), subscriptionId: sub.id })
    if (outcome.ok) out.sent++
    else if (isGone(outcome)) {
      await removeSubscriptionById(db, sub.id, sub.personId)
      out.removed++
    } else out.failed++
  }
  return out
}

export async function registerDevice(
  db: Database,
  body: PushSubscribeBody,
  request: Request,
  recipient: Recipient = owner,
) {
  if (!pushConfig()) return Response.json({ configured: false }, { status: 409 })
  try {
    const row = await saveSubscription(
      db,
      body,
      request.headers.get('user-agent') ?? undefined,
      recipient,
      baselineSubscription,
    )
    return { configured: true, id: row.id }
  } catch (error) {
    if (error instanceof SubscriptionMismatch)
      return Response.json({ error: 'Subscription does not match this device' }, { status: 409 })
    throw error
  }
}
