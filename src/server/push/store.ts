import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'

import type { PushDevice, PushSubscribeBody } from '../../shared/push'
import type { Database } from '../db'
import { panelPerson, pushSent, pushSubscription } from '../db/schema'

export type StoredSubscription = typeof pushSubscription.$inferSelect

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
  db: Database,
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

export async function subscriptionByEndpoint(
  db: Database,
  endpoint: string,
): Promise<StoredSubscription | undefined> {
  const [row] = await db
    .select()
    .from(pushSubscription)
    .where(eq(pushSubscription.endpoint, endpoint))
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

/** Removes `owner`'s device by its endpoint or its id; another's device is left as it is. */
export const removeOwnedSubscription = (
  db: Database,
  device: { endpoint: string } | { id: number },
  owner: DeviceOwner,
) =>
  db
    .delete(pushSubscription)
    .where(
      and(
        'endpoint' in device
          ? eq(pushSubscription.endpoint, device.endpoint)
          : eq(pushSubscription.id, device.id),
        ownedBy(owner),
      ),
    )

export const removeSubscriptionById = (db: Database, id: number) =>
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
export async function personForPush(db: Database, personId: number) {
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
export const deliveredTo = (db: Database, subscriptionId: number) =>
  db
    .select({ identity: pushSent.identity })
    .from(pushSent)
    .where(eq(pushSent.subscriptionId, subscriptionId))
    .then((rows) => rows.map((r) => r.identity))

/** Forgets items that left the inbox, so one that comes back is sent again. */
export async function forgetDelivered(
  db: Database,
  subscriptionId: number,
  identities: string[],
): Promise<void> {
  if (identities.length === 0) return
  await db
    .delete(pushSent)
    .where(and(eq(pushSent.subscriptionId, subscriptionId), inArray(pushSent.identity, identities)))
}

/** Forgets every item a device was sent: what its previous holder heard is not what its new one heard. */
export const forgetAllDelivered = (db: Database, subscriptionId: number) =>
  db.delete(pushSent).where(eq(pushSent.subscriptionId, subscriptionId))

export async function recordDelivery(
  db: Database,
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
