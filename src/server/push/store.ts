import { and, eq, inArray, isNull, sql } from 'drizzle-orm'

import type { PushDevice, PushStatus, PushSubscribeBody } from '../../shared/push'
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

const belongsTo = (personId: number | null) =>
  personId === null ? isNull(pushSubscription.personId) : eq(pushSubscription.personId, personId)

export type Recipient = { personId: number | null; allRequests: boolean }
export const owner: Recipient = { personId: null, allRequests: false }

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
    .leftJoin(panelPerson, eq(pushSubscription.personId, panelPerson.id))
    .where(
      and(
        eq(pushSubscription.endpoint, body.endpoint),
        belongsTo(personId),
        eq(pushSubscription.auth, body.keys.auth),
        eq(pushSubscription.p256dh, body.keys.p256dh),
      ),
    )
  if (!row || (personId !== null && row.role !== 'requester' && row.role !== 'pm'))
    return { id: null }
  return { id: row.id, allRequests: row.role === 'pm' && row.allRequests }
}

/** Serialize even the first registration. A different recipient or scope gets a fresh delivery history and binding. */
export async function saveSubscription(
  db: Database,
  body: PushSubscribeBody,
  userAgent: string | undefined,
  recipient: Recipient = owner,
  baseline?: (tx: Database, id: number, recipient: Recipient) => Promise<void>,
): Promise<StoredSubscription> {
  const values = {
    ...recipient,
    endpoint: body.endpoint,
    ...body.keys,
    label: labelFromUserAgent(userAgent),
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${body.endpoint}, 0))`)
    const [old] = await tx
      .select()
      .from(pushSubscription)
      .where(eq(pushSubscription.endpoint, body.endpoint))
      .for('update')
    if (old) {
      // An endpoint alone is not proof that this caller holds the browser's subscription.
      if (
        old.personId !== recipient.personId &&
        (old.auth !== values.auth || old.p256dh !== values.p256dh)
      )
        throw new SubscriptionMismatch()
      if (old.personId === recipient.personId && old.allRequests === recipient.allRequests) {
        const [row] = await tx
          .update(pushSubscription)
          .set(values)
          .where(eq(pushSubscription.id, old.id))
          .returning()
        return row
      }
      await tx.delete(pushSubscription).where(eq(pushSubscription.id, old.id))
    }
    const [row] = await tx.insert(pushSubscription).values(values).returning()
    await baseline?.(tx, row.id, recipient)
    return row
  })
}

export class SubscriptionMismatch extends Error {}

export const removeSubscription = (
  db: Database,
  endpoint: string,
  personId: number | null = null,
) =>
  db
    .delete(pushSubscription)
    .where(and(eq(pushSubscription.endpoint, endpoint), belongsTo(personId)))
    .returning({ id: pushSubscription.id })

export const removeSubscriptionById = (db: Database, id: number, personId: number | null = null) =>
  db.delete(pushSubscription).where(and(eq(pushSubscription.id, id), belongsTo(personId)))

export const listSubscriptions = (db: Database) =>
  db.select().from(pushSubscription).where(belongsTo(null)).orderBy(pushSubscription.id)

export const personSubscriptions = (db: Database) =>
  db
    .select({ sub: pushSubscription, role: panelPerson.role })
    .from(pushSubscription)
    .innerJoin(panelPerson, eq(panelPerson.id, pushSubscription.personId))
    .where(inArray(panelPerson.role, ['requester', 'pm']))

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

export async function recordDelivery(
  db: Database,
  subscriptionId: number,
  identity: string,
  at: string,
): Promise<void> {
  // The registration may have been replaced while the push service was responding.
  await db.transaction(async (tx) => {
    const [current] = await tx
      .update(pushSubscription)
      .set({ lastSuccessAt: new Date() })
      .where(eq(pushSubscription.id, subscriptionId))
      .returning({ id: pushSubscription.id })
    if (current)
      await tx
        .insert(pushSent)
        .values({ identity, itemAt: new Date(at), subscriptionId })
        .onConflictDoNothing()
  })
}
