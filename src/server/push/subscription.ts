import type { RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import type { Database } from '../db'
import { personOf } from '../panel/business-board'
import { roleOf } from '../panel/policy'

import { pushConfig } from './config'
import { PushEndpoint } from './endpoint'
import { baselineSubscription, messagesFor, testMessage } from './pass'
import { removeSubscriptionById, saveSubscription, subscriptionFor } from './store'

export const SubscribeBody = z.object({
  endpoint: PushEndpoint,
  keys: z.object({ p256dh: z.string().min(1).max(512), auth: z.string().min(1).max(512) }),
})

export const PushAction = z.discriminatedUnion('push', [
  z.object({ push: z.literal('status'), device: SubscribeBody.optional(), owner: z.boolean() }),
  z.object({ push: z.literal('subscribe'), device: SubscribeBody, allRequests: z.boolean() }),
  z.object({ push: z.literal('unsubscribe'), device: SubscribeBody }),
  z.object({
    push: z.literal('display'),
    device: SubscribeBody,
    subscriptionId: z.number().int().positive(),
    identity: z.string().min(1).max(512),
  }),
])

export async function pushAction(
  db: Database,
  subject: RouteSubject | undefined,
  body: z.infer<typeof PushAction>,
  userAgent?: string,
) {
  const role = roleOf(subject)
  const personId = personOf(subject)
  const refused = () => Response.json({ error: 'Device unavailable' }, { status: 403 })
  if (role !== 'owner' && role !== 'pm' && role !== 'requester') return refused()
  const config = pushConfig()
  if (body.push === 'status') {
    if (body.owner !== (role === 'owner')) return refused()
    const sub = body.device && (await subscriptionFor(db, body.device, personId))
    return {
      configured: !!config,
      publicKey: config?.publicKey,
      subscribed: !!sub,
      allRequests: role === 'pm' && !!sub?.allRequests,
    }
  }
  if (body.push === 'subscribe') {
    if (!config) return Response.json({ configured: false }, { status: 409 })
    if (personId === null || (body.allRequests && role !== 'pm')) return refused()
    await saveSubscription(
      db,
      body.device,
      userAgent,
      personId,
      body.allRequests,
      baselineSubscription,
    )
    return { ok: true }
  }
  const sub = await subscriptionFor(db, body.device, personId)
  if (!sub) return refused()
  if (body.push === 'unsubscribe') {
    if (personId === null) return refused()
    const removed = await removeSubscriptionById(db, sub.id, personId)
    return removed.length ? { ok: true } : refused()
  }
  if (!config || sub.id !== body.subscriptionId) return refused()
  if (personId === null && body.identity === 'push-test') return testMessage(config.origin)
  const items = await messagesFor(db, sub, config.origin)
  return items.find((item) => item.identity === body.identity)?.payload ?? refused()
}
