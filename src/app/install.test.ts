import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import { describe, expect, it, vi } from 'vitest'

const root = join(__dirname, '..', '..')
const read = (file: string) => readFileSync(join(root, file), 'utf8')

/** A window the worker can find: where it is, and whether it was focused or sent elsewhere. */
const windowAt = (url: string) => ({ url, focus: vi.fn(async () => 'focused'), navigate: vi.fn() })

/** Runs the worker with fake clients and clicks a notification that links to `url`. */
async function click(url: string, windows: ReturnType<typeof windowAt>[]) {
  const listeners = new Map<string, (event: unknown) => void>()
  const openWindow = vi.fn(async () => 'opened')
  const self = {
    location: { origin: 'https://panel.test' },
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    clients: { matchAll: async () => windows, openWindow },
  }
  runInNewContext(read('public/sw.js'), { self, URL })
  let done: Promise<unknown> = Promise.resolve()
  listeners.get('notificationclick')!({
    notification: { close: vi.fn(), data: { url } },
    waitUntil: (promise: Promise<unknown>) => (done = promise),
  })
  return { result: await done, openWindow }
}

describe('push recipient verification', () => {
  function worker() {
    const listeners = new Map<string, (event: unknown) => void>()
    const visible: { data: unknown; close: () => void }[] = []
    const showNotification = vi.fn(async (_title: string, options: NotificationOptions) => {
      visible.push({ data: options.data, close: vi.fn() })
    })
    const fetch = vi.fn(async () => Response.json({ id: 7, allRequests: false }))
    const getNotifications = vi.fn(async () => visible)
    const self = {
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, listener),
      registration: {
        showNotification,
        getNotifications,
        pushManager: { getSubscription: async () => ({ toJSON: () => ({ endpoint: 'address' }) }) },
      },
    }
    const caches = {
      open: vi.fn(async () => {
        throw new Error('storage unavailable')
      }),
    }
    runInNewContext(read('public/sw.js'), { self, fetch, caches, URL })
    const push = (data: unknown) => {
      let done = Promise.resolve()
      listeners.get('push')!({
        data: { json: () => data },
        waitUntil: (promise: Promise<void>) => (done = promise),
      })
      return done
    }
    const change = () => listeners.get('message')!({ data: { type: 'push-session-changed' } })
    return { push, change, showNotification, fetch, caches, visible, getNotifications }
  }

  it('shows a verified push without a title as LoopFactory, grouped by its tag', async () => {
    const w = worker()
    await w.push({ subscriptionId: 7, body: 'b', url: '/' })
    expect(w.visible[0].close).not.toHaveBeenCalled()
    expect(w.showNotification).toHaveBeenCalledWith(
      'LoopFactory',
      expect.objectContaining({ body: 'b', tag: 'aifactory' }),
    )
  })

  it('suppresses unbound, mismatched, demoted and unverifiable messages without trusting storage', async () => {
    const w = worker()
    await w.push({ body: 'legacy' })
    await w.push({ subscriptionId: 6, body: 'other person' })
    await w.push({ subscriptionId: 7, allRequests: true, body: 'PM only' })
    for (const status of [401, 403, 503]) {
      w.fetch.mockResolvedValueOnce(new Response(null, { status }))
      await w.push({ subscriptionId: 7, body: 'private' })
    }
    w.fetch.mockRejectedValueOnce(new Error('offline'))
    await w.push({ subscriptionId: 7, body: 'private' })
    expect(w.showNotification).not.toHaveBeenCalled()
    expect(w.caches.open).not.toHaveBeenCalled()
    await w.push({ subscriptionId: 7, title: 'Live', body: 'v1' })
    expect(w.showNotification).toHaveBeenCalledTimes(1)
  })

  it.each(['session changed', 'worker message lost', 'verification failed'])(
    'closes an obsolete display that completes after logout (%s)',
    async (reason) => {
      const w = worker()
      const newer = { data: { subscriptionId: 8 }, close: vi.fn() }
      w.showNotification.mockImplementationOnce(async (_title, options) => {
        if (reason === 'session changed') w.change()
        else if (reason === 'worker message lost')
          w.fetch.mockResolvedValueOnce(Response.json({ id: null }))
        else w.fetch.mockRejectedValueOnce(new Error('offline'))
        w.visible.push({ data: options.data, close: vi.fn() }, newer)
      })
      await w.push({ subscriptionId: 7, body: 'old account' })
      expect(w.visible[0].close).toHaveBeenCalledOnce()
      expect(newer.close).not.toHaveBeenCalled()
    },
  )

  it('retries a transient notification lookup failure when removing a delayed display', async () => {
    const w = worker()
    w.getNotifications.mockRejectedValueOnce(new Error('temporarily unavailable'))
    w.showNotification.mockImplementationOnce(async (_title, options) => {
      w.change()
      w.visible.push({ data: options.data, close: vi.fn() })
    })
    await w.push({ subscriptionId: 7, body: 'old account' })
    expect(w.visible[0].close).toHaveBeenCalledOnce()
  })

  it('discards a successful status response overtaken by an account change', async () => {
    const w = worker()
    w.fetch.mockImplementationOnce(async () => {
      w.change()
      return Response.json({ id: 7, allRequests: false })
    })
    await w.push({ subscriptionId: 7, body: 'earlier session' })
    expect(w.showNotification).not.toHaveBeenCalled()
  })
})

describe('a click on a notification', () => {
  it('focuses a window already at the link', async () => {
    const other = windowAt('https://panel.test/chat/1')
    const there = windowAt('https://panel.test/tasks/4')
    const { result, openWindow } = await click('/tasks/4', [other, there])
    expect(result).toBe('focused')
    expect(there.focus).toHaveBeenCalled()
    expect(other.focus).not.toHaveBeenCalled()
    expect(other.navigate).not.toHaveBeenCalled()
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('opens a new window and leaves the others where they are, drafts included', async () => {
    const other = windowAt('https://panel.test/chat/1')
    const { result, openWindow } = await click('/tasks/4', [other])
    expect(result).toBe('opened')
    expect(openWindow).toHaveBeenCalledWith('/tasks/4')
    expect(other.navigate).not.toHaveBeenCalled()
    expect(other.focus).not.toHaveBeenCalled()
  })
})
