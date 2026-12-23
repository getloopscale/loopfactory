import type { Pool } from 'pg'

import type { BusinessCard } from '../../shared/business-board'
import { recipientOf, type PushSubscribeBody } from '../../shared/push'
import type { Database } from '../db'
import { ActionRefused } from '../panel/actions'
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
  forgetDelivered,
  listPersonSubscriptions,
  listSubscriptions,
  personForPush,
  recordDelivery,
  lockEndpoint,
  removeSubscriptionById,
  saveSubscription,
  whileOwned,
  type DeviceOwner,
  type StoredSubscription,
  type Writer,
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
      // A device is read and each message sent and recorded while its row is held, and only while it is still whose
      // it was when listed (`whileOwned`): a browser another sign-in took meanwhile gets nothing more. One message is
      // one transaction, so what was sent stays recorded whatever fails after it.
      const subscriptions = await listSubscriptions(db)
      if (subscriptions.length > 0) {
        const items = await inbox(db)
        const alerts = await inboxAlerts(db)
        for (const listed of subscriptions) {
          await deliver(
            deps,
            listed.id,
            null,
            result,
            log,
            async () => true,
            (delivered) => ({
              gone: departed(items, delivered, alerts),
              messages: newMessages(items, delivered, config.origin, alerts),
            }),
          )
        }
      }
      // A person's devices hear only the board items of the requests that person may hear of (#1196).
      const boards = new Map<number, BusinessCard[]>()
      for (const { subscription: listed, person } of await listPersonSubscriptions(db)) {
        let cards = boards.get(person.id)
        if (!cards) {
          cards = await boardOf(db, person)
          boards.set(person.id, cards)
        }
        const told = cards
        // The role and the choice the board was read with must still hold: a PM made a requester meanwhile, or one
        // who chose only their own, hears nothing more of the others; the next pass reads them again.
        const sameScope = async (tx: Writer) => {
          const now = await personForPush(tx, person.id)
          return now?.role === person.role && now.pushEveryRequest === person.pushEveryRequest
        }
        await deliver(deps, listed.id, person.id, result, log, sameScope, (delivered) => ({
          gone: boardDeparted(told, delivered),
          messages: boardMessages(told, delivered, config.origin),
        }))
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

/**
 * Sends one device what it was not told, recording each message; a gone endpoint is deleted and gets nothing more.
 * Every step holds the device's row and first checks that it is still `owner`'s and that `stillHolds`.
 */
async function deliver(
  deps: PushPassDeps,
  subscriptionId: number,
  owner: DeviceOwner,
  result: PushPassResult,
  log: (line: Record<string, unknown>) => void,
  stillHolds: (tx: Writer) => Promise<boolean>,
  plan: (delivered: string[]) => { gone: string[]; messages: PushMessage[] },
): Promise<void> {
  const guarded = <T>(work: (tx: Writer, sub: StoredSubscription) => Promise<T>) =>
    whileOwned(deps.db, subscriptionId, owner, async (tx, sub) =>
      (await stillHolds(tx)) ? work(tx, sub) : undefined,
    )
  const messages = await guarded(async (tx, sub) => {
    const delivered = await deliveredTo(tx, sub.id)
    const { gone, messages } = plan(delivered)
    await forgetDelivered(tx, sub.id, gone)
    return messages
  })
  for (const message of messages ?? []) {
    const next = await guarded(async (tx, sub) => {
      const outcome = await deps.sender(sub, { ...message.payload, for: recipientOf(owner) })
      if (outcome.ok) {
        await recordDelivery(tx, sub.id, message.identity, message.at)
        result.sent++
        return 'next'
      }
      if (isGone(outcome)) {
        await removeSubscriptionById(tx, sub.id)
        result.removed++
        return 'stop'
      }
      result.failed++
      log({
        event: 'push_failed',
        subscription: sub.id,
        status: outcome.status ?? null,
        reason: outcome.reason,
      })
      return 'next'
    })
    if (next !== 'next') return
  }
}

type Told = { identity: string; at: string }

/** What the inbox has now, as the items a device that subscribes now holds as already told. */
async function inboxTold(db: Database): Promise<Told[]> {
  return [
    ...(await inbox(db)).map((item) => ({ identity: identityOf(item), at: item.at })),
    ...(await inboxAlerts(db)).map((alert) => ({
      identity: alertIdentity(alert),
      at: alert.since,
    })),
  ]
}

/** What the board tells a person now, as the items a device of theirs that subscribes now holds as already told. */
async function boardTold(db: Database, personId: number): Promise<Told[]> {
  const person = await personForPush(db, personId)
  if (!person) return []
  return boardMessages(await boardOf(db, person), [], '').map(({ identity, at }) => ({
    identity,
    at,
  }))
}

/** A device that just subscribed holds what the inbox has now as already told: it hears only what is new. */
export async function baselineSubscription(db: Database, subscriptionId: number): Promise<void> {
  for (const told of await inboxTold(db)) {
    await recordDelivery(db, subscriptionId, told.identity, told.at)
  }
}

/**
 * The refusal of an endpoint another sign-in holds. An endpoint and its keys never change hands: a push already
 * accepted for its holder may still reach the browser for up to a day, so whoever signs in next makes a subscription
 * of their own (the browser drops the old one with its keys), and the old row goes with its first 404 or 410.
 */
export const HELD_BY_ANOTHER = 'this browser is subscribed for another sign-in: subscribe it anew'

/**
 * Keeps this browser's subscription for `owner` (the owner's `null`, or a person). A new endpoint hears only what is
 * new from now; subscribing again as the same one replaces the keys and the label; one another sign-in holds is
 * refused (`HELD_BY_ANOTHER`). It holds the endpoint's row while it does, as a pass does while it sends to it.
 */
export async function subscribeDevice(
  db: Database,
  body: PushSubscribeBody,
  userAgent: string | undefined,
  owner: DeviceOwner,
): Promise<StoredSubscription> {
  // Read before the row is held: an item that appears meanwhile is new, and the next pass tells it.
  const baseline = owner === null ? await inboxTold(db) : await boardTold(db, owner)
  return db.transaction(async (tx) => {
    const before = await lockEndpoint(tx, body.endpoint)
    if (before && before.personId !== owner) throw new ActionRefused(HELD_BY_ANOTHER)
    const row = await saveSubscription(tx, body, userAgent, owner)
    // A second insert of a new endpoint waits for the first and lands here: refuse it unless it is the same holder.
    if (!row || row.personId !== owner) throw new ActionRefused(HELD_BY_ANOTHER)
    if (before) return row
    for (const told of baseline) await recordDelivery(tx, row.id, told.identity, told.at)
    return row
  })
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
  for (const listed of await listSubscriptions(db)) {
    // Only while the device is still the owner's: a browser a person took meanwhile gets no test.
    await whileOwned(db, listed.id, null, async (tx, sub) => {
      const outcome = await sender(sub, { ...testMessage(config.origin), for: recipientOf(null) })
      if (outcome.ok) out.sent++
      else if (isGone(outcome)) {
        await removeSubscriptionById(tx, sub.id)
        out.removed++
      } else out.failed++
    })
  }
  return out
}
