// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { pushStatus, refreshPushIdentity } from './push-identity'

const sub = {
  toJSON: () => ({ endpoint: 'device' }),
  unsubscribe: vi.fn(),
} as unknown as PushSubscription
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function browser() {
  const current = { data: { binding: 2 }, close: vi.fn() }
  const other = { data: { binding: 1 }, close: vi.fn() }
  const pm = { data: { binding: 2, requiresPm: true }, close: vi.fn() }
  const postMessage = vi.fn()
  const registration = {
    active: { postMessage },
    getNotifications: async () => [current, other, pm],
    pushManager: { getSubscription: async () => sub },
  }
  vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve(registration) } })
  vi.stubGlobal('caches', {
    open: vi.fn().mockRejectedValue(new Error('storage unavailable')),
    delete: vi.fn().mockRejectedValue(new Error('locked')),
  })
  return { current, other, pm, postMessage }
}

it('closes stale notifications on sign-in and all on sign-out without trusting cache storage', async () => {
  const { current, other, pm, postMessage } = browser()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ subscribed: true, id: 2, allRequests: false })),
  )
  await refreshPushIdentity(true)
  expect(other.close).toHaveBeenCalled()
  expect(pm.close).toHaveBeenCalled()
  expect(current.close).not.toHaveBeenCalled()
  await refreshPushIdentity(false)
  expect(current.close).toHaveBeenCalled()
  expect(postMessage).toHaveBeenCalledTimes(2)
  expect(sub.unsubscribe).not.toHaveBeenCalled()
})

it('keeps the subscription across failed and malformed checks and recovers', async () => {
  const { current } = browser()
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ subscribed: true }))
      .mockResolvedValueOnce(Response.json({ subscribed: true, id: 2, allRequests: false })),
  )
  await refreshPushIdentity(true)
  expect(current.close).toHaveBeenCalled()
  await expect(pushStatus(sub)).rejects.toThrow()
  expect(await pushStatus(sub)).toMatchObject({ id: 2 })
  expect(sub.unsubscribe).not.toHaveBeenCalled()
})

it('still removes visible notifications if the outgoing worker cannot receive messages', async () => {
  const { current, other, postMessage } = browser()
  postMessage.mockImplementation(() => {
    throw new Error('redundant worker')
  })
  await refreshPushIdentity(false)
  expect(current.close).toHaveBeenCalled()
  expect(other.close).toHaveBeenCalled()
})
