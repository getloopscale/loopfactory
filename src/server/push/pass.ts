import type { Pool } from 'pg'

import type { BusinessCard } from '../../shared/business-board'
import type { PushSubscribeBody } from '../../shared/push'
import type { Database } from '../db'
import { businessBoard } from '../panel/business-board'
import { inbox, inboxAlerts } from '../panel/queries'

import type { PushConfig } from './config'
import {
  alertIdentity,
  boardDeparted,
  boardMessages,
  cardsFor,
  departed,
  identityOf,
  newMessages,
  type PushMessage,
} from './notify'
import type { PushSender } from './send'
import { isGone } from './send'
import {
  deliveredTo,
  forgetAllDelivered,
  forgetDelivered,
  listPersonSubscriptions,
  listSubscriptions,
  personForPush,
  recordDelivery,
  removeSubscriptionById,
  saveSubscription,
  subscriptionByEndpoint,
  type DeviceOwner,
  type StoredSubscription,
} from './store'

type Person = NonNullable<Awaited<ReturnType<typeof personForPush>>>

/** The business board as the person sees it now, through the same read as their page (`businessBoard`). */
async function boardOf(db: Database, person: Person): Promise<BusinessCard[]> {
  const view = await businessBoard(db, {
    id: `person:${person.id}`,
    role: person.role,
    person: person.id,
    actor: `person:${person.id}`,
  } as Parameters<typeof businessBoard>[1])
  return cardsFor(view.cards, person)
}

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
 * One pass: every new inbox item goes once to every one of the owner's devices, and every request of the business
 * board that entered "Needs your answer" or "Live" once to each device of the people who may hear of it (#1196). An
 * item is the same while its identity stays, whatever new events its task gets; one that left and came back is sent
 * again. A gone endpoint is deleted; any other failure is logged and tried again next pass.
 * One pass runs at a time on any process (an advisory lock), so two never send the same message.
 */
export async function pushPass(deps: PushPassDeps): Promise<PushPassResult | undefined> {
  const { db, config } = deps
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
      const send = (sub: StoredSubscription, messages: PushMessage[]) =>
        deliver(deps, sub, messages, result, log)
      const subscriptions = await listSubscriptions(db)
      if (subscriptions.length > 0) {
        const items = await inbox(db)
        const alerts = await inboxAlerts(db)
        for (const sub of subscriptions) {
          const delivered = await deliveredTo(db, sub.id)
          await forgetDelivered(db, sub.id, departed(items, delivered, alerts))
          await send(sub, newMessages(items, delivered, config.origin, alerts))
        }
      }
      // A person's devices hear only the board items of the requests that person may hear of (#1196).
      const boards = new Map<number, BusinessCard[]>()
      for (const { subscription: sub, person } of await listPersonSubscriptions(db)) {
        let cards = boards.get(person.id)
        if (!cards) {
          cards = await boardOf(db, person)
          boards.set(person.id, cards)
        }
        const delivered = await deliveredTo(db, sub.id)
        await forgetDelivered(db, sub.id, boardDeparted(cards, delivered))
        await send(sub, boardMessages(cards, delivered, config.origin))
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

/** Sends each message to one device, recording it; a gone endpoint is deleted and gets nothing more. */
async function deliver(
  deps: PushPassDeps,
  sub: StoredSubscription,
  messages: PushMessage[],
  result: PushPassResult,
  log: (line: Record<string, unknown>) => void,
): Promise<void> {
  for (const message of messages) {
    const outcome = await deps.sender(sub, message.payload)
    if (outcome.ok) {
      await recordDelivery(deps.db, sub.id, message.identity, message.at)
      result.sent++
    } else if (isGone(outcome)) {
      await removeSubscriptionById(deps.db, sub.id)
      result.removed++
      return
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

/** A device that just subscribed holds what the inbox has now as already told: it hears only what is new. */
export async function baselineSubscription(db: Database, subscriptionId: number): Promise<void> {
  for (const item of await inbox(db)) {
    await recordDelivery(db, subscriptionId, identityOf(item), item.at)
  }
  for (const alert of await inboxAlerts(db)) {
    await recordDelivery(db, subscriptionId, alertIdentity(alert), alert.since)
  }
}

/** A person's device that just subscribed holds the board's told items as already told, as the owner's does. */
export async function baselinePersonSubscription(
  db: Database,
  subscriptionId: number,
  personId: number,
): Promise<void> {
  const person = await personForPush(db, personId)
  if (!person) return
  for (const message of boardMessages(await boardOf(db, person), [], '')) {
    await recordDelivery(db, subscriptionId, message.identity, message.at)
  }
}

/**
 * Keeps this browser's subscription for `owner` (the owner's `null`, or a person). A new endpoint, or one another
 * sign-in held before, forgets what it was sent and hears only what is new from now; subscribing again as the same
 * one changes nothing else.
 */
export async function subscribeDevice(
  db: Database,
  body: PushSubscribeBody,
  userAgent: string | undefined,
  owner: DeviceOwner,
): Promise<StoredSubscription> {
  const before = await subscriptionByEndpoint(db, body.endpoint)
  const row = await saveSubscription(db, body, userAgent, owner)
  if (before && before.personId === owner) return row
  await forgetAllDelivered(db, row.id)
  if (owner === null) await baselineSubscription(db, row.id)
  else await baselinePersonSubscription(db, row.id, owner)
  return row
}

const NOT_CONFIGURED = { configured: false } as const

/** The message a test sends: the product's name, and a link back to the panel. */
export const testMessage = (origin: string) => ({
  title: 'LoopFactory',
  body: 'Notifications are on for this device.',
  url: origin,
  tag: 'push-test',
})

/** A test message to every one of the owner's devices, now. A gone endpoint is deleted, as in a pass. */
export async function sendTest(
  deps: Pick<PushPassDeps, 'db' | 'config' | 'sender'>,
): Promise<{ configured: boolean; sent: number; failed: number; removed: number }> {
  const { db, config, sender } = deps
  if (!config) return { ...NOT_CONFIGURED, sent: 0, failed: 0, removed: 0 }
  const out = { configured: true, sent: 0, failed: 0, removed: 0 }
  for (const sub of await listSubscriptions(db)) {
    const outcome = await sender(sub, testMessage(config.origin))
    if (outcome.ok) out.sent++
    else if (isGone(outcome)) {
      await removeSubscriptionById(db, sub.id)
      out.removed++
    } else out.failed++
  }
  return out
}
