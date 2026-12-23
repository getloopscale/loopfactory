// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { pushStatus, refreshPushIdentity, savedPushBinding } from './push-identity'

const sub = {
  toJSON: () => ({ endpoint: 'device' }),
  unsubscribe: vi.fn(),
} as unknown as PushSubscription
const manager = { getSubscription: async () => sub } as PushManager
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
  await refreshPushIdentity([{ id: 2, allRequests: false }])
  expect(other.close).toHaveBeenCalled()
  expect(pm.close).toHaveBeenCalled()
  expect(current.close).not.toHaveBeenCalled()
  await refreshPushIdentity()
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
  await refreshPushIdentity()
  expect(current.close).toHaveBeenCalled()
  await expect(pushStatus(manager)).rejects.toThrow('offline')
  await expect(pushStatus(manager)).rejects.toThrow('Invalid subscription status')
  expect(await pushStatus(manager)).toMatchObject({ id: 2 })
  expect(sub.unsubscribe).not.toHaveBeenCalled()
})

it('still removes visible notifications if the outgoing worker cannot receive messages', async () => {
  const { current, other, postMessage } = browser()
  postMessage.mockImplementation(() => {
    throw new Error('redundant worker')
  })
  await refreshPushIdentity()
  expect(current.close).toHaveBeenCalled()
  expect(other.close).toHaveBeenCalled()
})

it('closes already-visible notifications immediately while verification stalls and allows a retry', async () => {
  vi.useFakeTimers()
  try {
    const { other } = browser()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    )
    const check = pushStatus(manager)
    const rejected = expect(check).rejects.toThrow(/timed out/)
    const cleanup = refreshPushIdentity()
    await vi.advanceTimersByTimeAsync(0)
    expect(other.close).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    await rejected
    await cleanup
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ subscribed: true, id: 2, allRequests: false })),
    )
    await expect(pushStatus(manager)).resolves.toMatchObject({ id: 2 })
    expect(sub.unsubscribe).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('continues closing old notifications if the browser fails to close one', async () => {
  const { current, other, pm } = browser()
  current.close.mockImplementation(() => {
    throw new Error('already gone')
  })
  await refreshPushIdentity()
  expect(other.close).toHaveBeenCalled()
  expect(pm.close).toHaveBeenCalled()
})

it('keeps unread owner messages when another window loads the same account', async () => {
  const { current, other } = browser()
  const bindings = [{ id: 2, allRequests: false }]
  await refreshPushIdentity(bindings)
  await refreshPushIdentity(bindings)
  expect(current.close).not.toHaveBeenCalled()
  expect(other.close).toHaveBeenCalled()
})

it('keeps PM notifications only while this binding has all-request access', async () => {
  const { current, pm } = browser()
  await refreshPushIdentity([{ id: 2, allRequests: true }])
  expect(pm.close).not.toHaveBeenCalled()
  await refreshPushIdentity([{ id: 2, allRequests: false }])
  expect(pm.close).toHaveBeenCalled()
  expect(current.close).not.toHaveBeenCalled()
})

it('treats malformed session bindings as unverified during cleanup', async () => {
  const { current, other, pm } = browser()
  await refreshPushIdentity([null, { id: 2, allRequests: 'false' }] as never)
  expect(current.close).toHaveBeenCalled()
  expect(other.close).toHaveBeenCalled()
  expect(pm.close).toHaveBeenCalled()
})

it('a malformed saved scope cannot preserve PM content or dismiss own requests', async () => {
  const { current, pm } = browser()
  await savedPushBinding(2, 'false' as never)
  expect(pm.close).toHaveBeenCalled()
  expect(current.close).not.toHaveBeenCalled()
})
