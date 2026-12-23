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
