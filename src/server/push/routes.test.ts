import { evaluateRoutePolicy, type RoutePolicy } from 'loopzero/server/define'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { GET as list } from '../routes/panel/push'
import { GET as key } from '../routes/panel/push/key'
import { POST as subscribe } from '../routes/panel/push/subscribe'
import { POST as ownerStatus } from '../routes/panel/push/status'
import { POST as test } from '../routes/panel/push/test'
import { POST as unsubscribe } from '../routes/panel/push/unsubscribe'
import { GET as boardKey, pushPerson } from '../routes/requests/push'
import { POST as boardScope } from '../routes/requests/push/scope'
import { POST as boardStatus } from '../routes/requests/push/status'
import { POST as boardSubscribe } from '../routes/requests/push/subscribe'
import { POST as boardUnsubscribe } from '../routes/requests/push/unsubscribe'

const SECRET = 'PRIVATE-KEY-DO-NOT-LEAK'
const input = (subject: { id: string; role?: string } | null) => ({
  subject,
  query: {},
  body: {},
  params: {},
})

afterEach(() => vi.unstubAllEnvs())

describe('the push routes', () => {
  it.each([
    ['key', key],
    ['list', list],
    ['subscribe', subscribe],
    ['unsubscribe', unsubscribe],
    ['test', test],
    ['status', ownerStatus],
  ])('%s is for the owner only', async (_name, route) => {
    const policy = route.policy as RoutePolicy<unknown, unknown, unknown>
    expect(await evaluateRoutePolicy(policy, input(null))).toMatchObject({ allowed: false })
    expect(await evaluateRoutePolicy(policy, input({ id: 'owner' }))).toEqual({ allowed: true })
  })

  it('says push is not configured without the keys', async () => {
    vi.stubEnv('FACTORY_PUSH_PUBLIC_KEY', '')
    vi.stubEnv('FACTORY_PUSH_PRIVATE_KEY', '')
    vi.stubEnv('FACTORY_PANEL_ORIGIN', '')
    const handler = key.handler as unknown as () => unknown
    expect(await handler()).toEqual({ configured: false })
  })

  it('answers the public key and never the private one', async () => {
    vi.stubEnv('FACTORY_PUSH_PUBLIC_KEY', 'pub')
    vi.stubEnv('FACTORY_PUSH_PRIVATE_KEY', SECRET)
    vi.stubEnv('FACTORY_PANEL_ORIGIN', 'https://panel.example')
    const handler = key.handler as unknown as () => unknown
    const body = JSON.stringify(await handler())
    expect(body).toContain('pub')
    expect(body).not.toContain(SECRET)
  })

  it('refuses to subscribe an address that is not a push service', () => {
    const schema = subscribe.body as { safeParse: (v: unknown) => { success: boolean } }
    const keys = { p256dh: 'a', auth: 'b' }
    expect(schema.safeParse({ endpoint: 'https://fcm.googleapis.com/x', keys }).success).toBe(true)
    for (const endpoint of [
      'http://169.254.169.254/',
      'https://localhost/x',
      'https://10.0.0.1/x',
    ]) {
      expect(schema.safeParse({ endpoint, keys }).success).toBe(false)
    }
    const remove = unsubscribe.body as { safeParse: (v: unknown) => { success: boolean } }
    expect(remove.safeParse({ endpoint: 'https://localhost/x' }).success).toBe(false)
  })
})

describe('the status routes (#1196)', () => {
  it.each([
    ['owner', ownerStatus],
    ['board', boardStatus],
  ])('%s asks for the keys with the endpoint: an endpoint alone proves nothing', (_name, route) => {
    const schema = route.body as { safeParse: (v: unknown) => { success: boolean } }
    const endpoint = 'https://fcm.googleapis.com/x'
    expect(schema.safeParse({ endpoint }).success).toBe(false)
    expect(schema.safeParse({ endpoint, keys: { p256dh: 'a', auth: 'b' } }).success).toBe(true)
  })
})

describe('the business board push routes (#1196)', () => {
  const ALICE = { id: 'person:1', role: 'requester' }
  const PM = { id: 'person:7', role: 'pm' }
  const allowed = async (
    route: { policy?: unknown },
    subject: { id: string; role?: string } | null,
  ) =>
    (
      await evaluateRoutePolicy(
        route.policy as RoutePolicy<unknown, unknown, unknown>,
        input(subject),
      )
    ).allowed

  it.each([
    ['key', boardKey],
    ['subscribe', boardSubscribe],
    ['unsubscribe', boardUnsubscribe],
    ['status', boardStatus],
  ])('%s admits a requester and a PM, and nobody signed out', async (_name, route) => {
    expect(await allowed(route, ALICE)).toBe(true)
    expect(await allowed(route, PM)).toBe(true)
    expect(await allowed(route, null)).toBe(false)
  })

  it('lets only a PM choose every request', async () => {
    expect(await allowed(boardScope, PM)).toBe(true)
    expect(await allowed(boardScope, ALICE)).toBe(false)
  })

  it('acts for the signed-in person and never for the owner, who has the inbox', () => {
    expect(pushPerson({ subject: ALICE })).toBe(1)
    expect(pushPerson({ subject: PM })).toBe(7)
    expect(() => pushPerson({ subject: { id: 'owner', role: 'owner' } })).toThrow()
  })

  it('takes only the address of a push service', () => {
    const schema = boardSubscribe.body as { safeParse: (v: unknown) => { success: boolean } }
    const keys = { p256dh: 'a', auth: 'b' }
    expect(schema.safeParse({ endpoint: 'https://fcm.googleapis.com/x', keys }).success).toBe(true)
    expect(schema.safeParse({ endpoint: 'https://localhost/x', keys }).success).toBe(false)
  })
})
