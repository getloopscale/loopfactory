import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'

import type { PushDevice, PushSubscribeBody } from '../../shared/push'
import type { Database } from '../db'
import { panelPerson, pushSent, pushSubscription } from '../db/schema'

export type StoredSubscription = typeof pushSubscription.$inferSelect

/** The database, or a transaction of it: what a write about one device needs. */
export type Writer = Pick<Database, 'select' | 'insert' | 'update' | 'delete'>

/** A short label from the user agent: the browser and the system, enough to tell the devices apart. */
export function labelFromUserAgent(ua: string | undefined): string {
  if (!ua) return 'Unknown device'
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser'
  const system = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : ''
  return system ? `${browser} on ${system}` : browser
}

/**
 * Whose device a subscription is: `null` for the owner's, a person's id on the list for theirs (#1196). The
 * endpoint is the browser's, so one browser shared by two sign-ins holds one row, and it is whoever subscribed last.
 */
export type DeviceOwner = number | null

const ownedBy = (owner: DeviceOwner) =>
  owner === null ? isNull(pushSubscription.personId) : eq(pushSubscription.personId, owner)

/** One row per endpoint: subscribing again replaces the keys, the label and whose device it is. */
export async function saveSubscription(
  db: Writer,
  body: PushSubscribeBody,
  userAgent: string | undefined,
  owner: DeviceOwner = null,
): Promise<StoredSubscription> {
  const values = {
    endpoint: body.endpoint,
    p256dh: body.keys.p256dh,
    auth: body.keys.auth,
    label: labelFromUserAgent(userAgent),
    personId: owner,
  }
  const [row] = await db
    .insert(pushSubscription)
    .values(values)
    .onConflictDoUpdate({
      target: pushSubscription.endpoint,
      set: { p256dh: values.p256dh, auth: values.auth, label: values.label, personId: owner },
    })
    .returning()
  return row
}

/** The row of an endpoint, locked until the transaction `tx` ends. */
export async function lockEndpoint(
  tx: Writer,
  endpoint: string,
): Promise<StoredSubscription | undefined> {
  const [row] = await tx
    .select()
    .from(pushSubscription)
    .where(eq(pushSubscription.endpoint, endpoint))
    .for('update')
  return row
}

/** Whether this endpoint is subscribed for `owner`: a row of another sign-in on the same browser is not. */
export async function isSubscribed(
  db: Database,
  endpoint: string,
  owner: DeviceOwner = null,
): Promise<boolean> {
  const rows = await db
    .select({ id: pushSubscription.id })
    .from(pushSubscription)
    .where(and(eq(pushSubscription.endpoint, endpoint), ownedBy(owner)))
  return rows.length > 0
}

/**
 * Removes `owner`'s device by its endpoint or its id, and says whether it did: another's device is left as it is, so
 * a browser whose subscription is now someone else's must keep it.
 */
export async function removeOwnedSubscription(
  db: Database,
  device: { endpoint: string } | { id: number },
  owner: DeviceOwner,
): Promise<boolean> {
  const removed = await db
    .delete(pushSubscription)
    .where(
      and(
        'endpoint' in device
          ? eq(pushSubscription.endpoint, device.endpoint)
          : eq(pushSubscription.id, device.id),
        ownedBy(owner),
      ),
    )
    .returning({ id: pushSubscription.id })
  return removed.length > 0
}

/**
 * Runs `work` on a device while holding its row, only when the device is still `owner`'s, with the row as it is now.
 * Every delivery, removal and change of whose device it is goes through this row's lock, so a browser that changed
 * hands after a pass read the list never gets, records or loses what was meant for its previous holder.
 */
export function whileOwned<T>(
  db: Database,
  subscriptionId: number,
  owner: DeviceOwner,
  work: (tx: Writer, sub: StoredSubscription) => Promise<T>,
): Promise<T | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(pushSubscription)
      .where(eq(pushSubscription.id, subscriptionId))
      .for('update')
    if (!row || row.personId !== owner) return undefined
    return work(tx, row)
  })
}

export const removeSubscriptionById = (db: Writer, id: number) =>
  db.delete(pushSubscription).where(eq(pushSubscription.id, id))

/** The owner's devices, which get the inbox. */
export const listSubscriptions = (db: Database) =>
  db
    .select()
    .from(pushSubscription)
    .where(isNull(pushSubscription.personId))
    .orderBy(pushSubscription.id)

/** The devices of the people on the list, with the role and the choice each person has now. */
export const listPersonSubscriptions = (db: Database) =>
  db
    .select({
      subscription: pushSubscription,
      person: PERSON_FOR_PUSH,
    })
    .from(pushSubscription)
    .innerJoin(panelPerson, eq(panelPerson.id, pushSubscription.personId))
    .where(isNotNull(pushSubscription.personId))
    .orderBy(pushSubscription.id)

const PERSON_FOR_PUSH = {
  id: panelPerson.id,
  role: panelPerson.role,
  pushEveryRequest: panelPerson.pushEveryRequest,
}

/** A person on the list as push reads them: the role they have now and a PM's choice of every request. */
export async function personForPush(db: Writer, personId: number) {
  const [row] = await db
    .select(PERSON_FOR_PUSH)
    .from(panelPerson)
    .where(eq(panelPerson.id, personId))
  return row ?? null
}

export async function setEveryRequest(
  db: Database,
  personId: number,
  every: boolean,
): Promise<void> {
  await db.update(panelPerson).set({ pushEveryRequest: every }).where(eq(panelPerson.id, personId))
}

export async function listDevices(db: Database): Promise<PushDevice[]> {
  return (await listSubscriptions(db)).map((s) => ({
    id: s.id,
    label: s.label,
    createdAt: s.createdAt.toISOString(),
    lastSuccessAt: s.lastSuccessAt?.toISOString() ?? null,
  }))
}

/** The identities this device was sent and that have not left the inbox since. */
export const deliveredTo = (db: Writer, subscriptionId: number) =>
  db
    .select({ identity: pushSent.identity })
    .from(pushSent)
    .where(eq(pushSent.subscriptionId, subscriptionId))
    .then((rows) => rows.map((r) => r.identity))

/** Forgets items that left the inbox, so one that comes back is sent again. */
export async function forgetDelivered(
  db: Writer,
  subscriptionId: number,
  identities: string[],
): Promise<void> {
  if (identities.length === 0) return
  await db
    .delete(pushSent)
    .where(and(eq(pushSent.subscriptionId, subscriptionId), inArray(pushSent.identity, identities)))
}

/** Forgets every item a device was sent: what its previous holder heard is not what its new one heard. */
export const forgetAllDelivered = (db: Writer, subscriptionId: number) =>
  db.delete(pushSent).where(eq(pushSent.subscriptionId, subscriptionId))

export async function recordDelivery(
  db: Writer,
  subscriptionId: number,
  identity: string,
  at: string,
): Promise<void> {
  await db
    .insert(pushSent)
    .values({ identity, itemAt: new Date(at), subscriptionId })
    .onConflictDoNothing()
  await db
    .update(pushSubscription)
    .set({ lastSuccessAt: new Date() })
    .where(eq(pushSubscription.id, subscriptionId))
}
