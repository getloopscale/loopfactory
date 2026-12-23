import { and, eq, inArray, isNull, sql } from 'drizzle-orm'

import type { PushBinding, PushDevice, PushStatus, PushSubscribeBody } from '../../shared/push'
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

const ownedBy = (personId: number | null) =>
  personId === null ? isNull(pushSubscription.personId) : eq(pushSubscription.personId, personId)

export class SubscriptionConflict extends Error {}

/** Serialize claims even for a new endpoint. A different binding starts with a fresh id and baseline. */
export async function saveSubscription(
  db: Database,
  body: PushSubscribeBody,
  userAgent: string | undefined,
  personId: number | null = null,
  allRequests = false,
  baseline?: (db: Database, row: StoredSubscription) => Promise<void>,
): Promise<StoredSubscription> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('push-device'), hashtext(${body.endpoint}))`,
    )
    const [old] = await tx
      .select()
      .from(pushSubscription)
      .where(eq(pushSubscription.endpoint, body.endpoint))
      .for('update')
    const label = labelFromUserAgent(userAgent)
    // Knowing the endpoint alone is never enough to take another account's device.
    const sameKeys = old && old.auth === body.keys.auth && old.p256dh === body.keys.p256dh
    if (old && old.personId !== personId && !sameKeys) throw new SubscriptionConflict()
    if (sameKeys && old.personId === personId && old.allRequests === allRequests) {
      await tx.update(pushSubscription).set({ label }).where(eq(pushSubscription.id, old.id))
      return { ...old, label }
    }
    if (old) await tx.delete(pushSubscription).where(eq(pushSubscription.id, old.id))
    const [row] = await tx
      .insert(pushSubscription)
      .values({
        endpoint: body.endpoint,
        ...body.keys,
        label,
        personId,
        allRequests,
      })
      .returning()
    await baseline?.(tx, row)
    return row
  })
}

// Session cleanup needs only the ids and scope, never another browser's address or keys.
export async function sessionBindings(
  db: Database,
  personId: number | null,
  pm: boolean,
): Promise<PushBinding[]> {
  const rows = await db
    .select({ id: pushSubscription.id, allRequests: pushSubscription.allRequests })
    .from(pushSubscription)
    .where(ownedBy(personId))
  return rows.map(({ id, allRequests }) => ({ id, allRequests: pm && allRequests }))
}

export async function subscriptionStatus(
  db: Database,
  body: PushSubscribeBody,
  personId: number | null,
): Promise<PushStatus> {
  const [row] = await db
    .select({
      id: pushSubscription.id,
      allRequests: pushSubscription.allRequests,
      role: panelPerson.role,
    })
    .from(pushSubscription)
    .leftJoin(panelPerson, eq(panelPerson.id, pushSubscription.personId))
    .where(
      and(
        ownedBy(personId),
        eq(pushSubscription.endpoint, body.endpoint),
        eq(pushSubscription.auth, body.keys.auth),
        eq(pushSubscription.p256dh, body.keys.p256dh),
      ),
    )
  return row && (personId === null || row.role === 'pm' || row.role === 'requester')
    ? { subscribed: true, id: row.id, allRequests: row.allRequests && row.role === 'pm' }
    : { subscribed: false }
}

export const removeSubscription = (
  db: Database,
  endpoint: string,
  personId: number | null = null,
) =>
  db
    .delete(pushSubscription)
    .where(and(ownedBy(personId), eq(pushSubscription.endpoint, endpoint)))
    .returning({ id: pushSubscription.id })

export const removeSubscriptionById = (db: Database, id: number, personId: number | null = null) =>
  db
    .delete(pushSubscription)
    .where(and(ownedBy(personId), eq(pushSubscription.id, id)))
    .returning({ id: pushSubscription.id })

export const listSubscriptions = (db: Database) =>
  db
    .select({ device: pushSubscription, role: panelPerson.role })
    .from(pushSubscription)
    .leftJoin(panelPerson, eq(panelPerson.id, pushSubscription.personId))
    .orderBy(pushSubscription.id)

/** A pass reads all devices up front. Recheck the binding and current role before sending. */
export async function stillEligible(db: Database, device: StoredSubscription, requiresPm = false) {
  const [row] = await db
    .select({ role: panelPerson.role })
    .from(pushSubscription)
    .leftJoin(panelPerson, eq(panelPerson.id, pushSubscription.personId))
    .where(and(eq(pushSubscription.id, device.id), ownedBy(device.personId)))
  if (!row) return false
  if (device.personId === null) return !requiresPm
  return requiresPm
    ? row.role === 'pm' && device.allRequests
    : row.role === 'pm' || row.role === 'requester'
}

/** The PM baseline can contain years of live requests. Insert in batches within the claim transaction. */
export async function recordBaseline(
  db: Database,
  subscriptionId: number,
  messages: { identity: string; at: string }[],
) {
  for (let i = 0; i < messages.length; i += 1000) {
    await db
      .insert(pushSent)
      .values(
        messages
          .slice(i, i + 1000)
          .map(({ identity, at }) => ({ subscriptionId, identity, itemAt: new Date(at) })),
      )
      .onConflictDoNothing()
  }
}

export async function listDevices(db: Database): Promise<PushDevice[]> {
  const devices = await db
    .select()
    .from(pushSubscription)
    .where(ownedBy(null))
    .orderBy(pushSubscription.id)
  return devices.map((s) => ({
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

export async function recordDelivery(
  db: Database,
  subscriptionId: number,
  identity: string,
  at: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    // A send can finish after this endpoint was transferred or removed.
    const rows = await tx
      .update(pushSubscription)
      .set({ lastSuccessAt: new Date() })
      .where(eq(pushSubscription.id, subscriptionId))
      .returning({ id: pushSubscription.id })
    if (rows.length)
      await tx
        .insert(pushSent)
        .values({ identity, itemAt: new Date(at), subscriptionId })
        .onConflictDoNothing()
  })
}
