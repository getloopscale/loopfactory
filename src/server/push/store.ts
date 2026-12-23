import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'

import type { PushDevice, PushSubscribeBody } from '../../shared/push'
import type { Database } from '../db'
import { pushSent, pushSubscription } from '../db/schema'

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

export async function subscriptionFor(
  db: Database,
  body: PushSubscribeBody,
  personId: number | null,
) {
  const [row] = await db
    .select()
    .from(pushSubscription)
    .where(
      and(
        eq(pushSubscription.endpoint, body.endpoint),
        ownedBy(personId),
        eq(pushSubscription.p256dh, body.keys.p256dh),
        eq(pushSubscription.auth, body.keys.auth),
      ),
    )
  return row
}

/** Serialize even the first claim of an endpoint. A changed recipient gets a fresh id,
 * so a delayed delivery or a gone response cannot act on the replacement. */
export async function saveSubscription(
  db: Database,
  body: PushSubscribeBody,
  userAgent: string | undefined,
  personId: number | null = null,
  allRequests = false,
  baseline?: (tx: Database, row: StoredSubscription) => Promise<void>,
): Promise<StoredSubscription> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${body.endpoint}, 1196))`)
    const [old] = await tx
      .select()
      .from(pushSubscription)
      .where(eq(pushSubscription.endpoint, body.endpoint))
      .for('update')
    const values = {
      endpoint: body.endpoint,
      p256dh: body.keys.p256dh,
      auth: body.keys.auth,
      label: labelFromUserAgent(userAgent),
      personId,
      allRequests,
    }
    if (
      old &&
      old.personId === personId &&
      old.allRequests === allRequests &&
      old.p256dh === values.p256dh &&
      old.auth === values.auth
    )
      return old
    if (old) {
      if (old.personId !== personId && (old.p256dh !== values.p256dh || old.auth !== values.auth))
        throw new Error('Subscription keys do not match this device')
      await tx.delete(pushSubscription).where(eq(pushSubscription.id, old.id))
    }
    const [row] = await tx.insert(pushSubscription).values(values).returning()
    await baseline?.(tx, row)
    return row
  })
}

export const removeSubscription = (
  db: Database,
  endpoint: string,
  personId: number | null = null,
) =>
  db
    .delete(pushSubscription)
    .where(and(eq(pushSubscription.endpoint, endpoint), ownedBy(personId)))
    .returning({ id: pushSubscription.id })

export const removeSubscriptionById = (db: Database, id: number, personId: number | null = null) =>
  db
    .delete(pushSubscription)
    .where(and(eq(pushSubscription.id, id), ownedBy(personId)))
    .returning({ id: pushSubscription.id })

export const listSubscriptions = (db: Database, ownersOnly = true) =>
  db
    .select()
    .from(pushSubscription)
    .where(ownersOnly ? ownedBy(null) : undefined)
    .orderBy(pushSubscription.id)

export async function listDevices(db: Database): Promise<PushDevice[]> {
  return (await listSubscriptions(db)).map((s) => ({
    id: s.id,
    label: s.label,
    createdAt: s.createdAt.toISOString(),
    lastSuccessAt: s.lastSuccessAt?.toISOString() ?? null,
  }))
}

export const deliveriesFor = (db: Database, subscriptionId: number) =>
  db.select().from(pushSent).where(eq(pushSent.subscriptionId, subscriptionId))

const pending = (subscriptionId: number, id: number) =>
  and(eq(pushSent.id, id), eq(pushSent.subscriptionId, subscriptionId), isNotNull(pushSent.retryAt))

export async function pendingDelivery(db: Database, subscriptionId: number, id: number) {
  const [row] = await db.select().from(pushSent).where(pending(subscriptionId, id))
  return row
}

export const setRetry = (db: Database, subscriptionId: number, id: number, retryAt: Date | null) =>
  db
    .update(pushSent)
    .set({ retryAt })
    .where(pending(subscriptionId, id))
    .returning({ id: pushSent.id })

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

/** Reserve before calling the provider. An acknowledgement can arrive before it answers. */
export async function recordDelivery(
  db: Database,
  subscriptionId: number,
  identity: string,
  at: string,
  retryAt: Date | null = null,
) {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: pushSubscription.id })
      .from(pushSubscription)
      .where(eq(pushSubscription.id, subscriptionId))
      .for('key share')
    if (!current) return
    const [row] = await tx
      .insert(pushSent)
      .values({ identity, itemAt: new Date(at), subscriptionId, retryAt })
      .onConflictDoNothing()
      .returning({ id: pushSent.id })
    return row
  })
}

export const recordSuccess = (db: Database, subscriptionId: number) =>
  db
    .update(pushSubscription)
    .set({ lastSuccessAt: new Date() })
    .where(eq(pushSubscription.id, subscriptionId))
