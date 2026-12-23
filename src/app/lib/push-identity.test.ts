import { afterEach, expect, it, vi } from 'vitest'
import { refreshPushIdentity } from './push-identity'

afterEach(() => vi.unstubAllGlobals())

it('closes private notifications across sign-in and sign-out without deleting subscriptions or depending on cache writes', async () => {
  const old = { data: { subscriptionId: 3 }, close: vi.fn() }
  const current = { data: { subscriptionId: 4 }, close: vi.fn() }
  const sub = { toJSON: () => ({}), unsubscribe: vi.fn() }
  const active = { postMessage: vi.fn() }
  const registration = {
    active,
    getNotifications: async () => [old, current],
    pushManager: { getSubscription: async () => sub },
  }
  vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => registration } })
  vi.stubGlobal('caches', {
    open: async () => {
      throw new Error('cache denied')
    },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ id: 4, allRequests: false })),
  )
  await refreshPushIdentity(true)
  expect(old.close).toHaveBeenCalledOnce()
  expect(current.close).not.toHaveBeenCalled()
  await refreshPushIdentity(false)
  expect(current.close).toHaveBeenCalledOnce()
  expect(active.postMessage).toHaveBeenCalledTimes(2)
  expect(sub.unsubscribe).not.toHaveBeenCalled()
})

it.each(['postMessage', 'getSubscription', 'close'])(
  'continues private notification cleanup when %s fails',
  async (failure) => {
    const fail = () => {
      throw new Error('unavailable')
    }
    const old = { data: { subscriptionId: 3 }, close: vi.fn() }
    const registration = {
      active: { postMessage: failure === 'postMessage' ? fail : vi.fn() },
      getNotifications: async () => [
        { data: {}, close: failure === 'close' ? fail : vi.fn() },
        old,
      ],
      pushManager: { getSubscription: async () => (failure === 'getSubscription' ? fail() : null) },
    }
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => registration } })
    await refreshPushIdentity(failure === 'getSubscription')
    expect(old.close).toHaveBeenCalledOnce()
  },
)

it('uses the ready worker for cleanup when registration lookup fails', async () => {
  const old = { data: { subscriptionId: 3 }, close: vi.fn() }
  const registration = { active: { postMessage: vi.fn() }, getNotifications: async () => [old] }
  vi.stubGlobal('navigator', {
    serviceWorker: {
      getRegistration: async () => {
        throw new Error('lookup failed')
      },
      ready: Promise.resolve(registration),
    },
  })
  await refreshPushIdentity(false)
  expect(old.close).toHaveBeenCalledOnce()
})

it('retries a transient notification lookup failure at sign-out', async () => {
  const old = { data: { subscriptionId: 3 }, close: vi.fn() }
  const getNotifications = vi
    .fn(async () => [old])
    .mockRejectedValueOnce(new Error('lookup failed'))
  vi.stubGlobal('navigator', {
    serviceWorker: { getRegistration: async () => ({ getNotifications }) },
  })
  await refreshPushIdentity(false)
  expect(old.close).toHaveBeenCalledOnce()
})
