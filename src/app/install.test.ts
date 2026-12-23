import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import { describe, expect, it, vi } from 'vitest'
import { refreshPushIdentity } from './lib/push-identity'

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
  function delayedResponse() {
    let finish!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => {
      finish = resolve
    })
    return { pending, finish }
  }

  function worker(channel?: unknown) {
    const listeners = new Map<string, (event: unknown) => void>()
    const visible: { data: unknown; close: () => void }[] = []
    const showNotification = vi.fn(async (_title: string, options: NotificationOptions) => {
      visible.push({ data: options.data, close: vi.fn() })
    })
    const status = vi.fn(async () => Response.json({ id: 7, allRequests: false }))
    const network = vi.fn(async (_request: Request) => new Response('session response'))
    const fetch = (request: string | Request) =>
      typeof request === 'string' ? status() : network(request)
    const getNotifications = vi.fn(async () => visible)
    // A stolen Web Lock rejects its request, even though the pending callback can still finish.
    const readers = new Map<() => void, string>()
    const locks = {
      request: vi.fn(
        async (name: string, options: { steal?: boolean }, work: () => Promise<unknown>) => {
          if (options.steal) {
            for (const [revoke, held] of readers) if (held === name) revoke()
            return work()
          }
          let revoke!: () => void
          const stolen = new Promise<never>((_, reject) => {
            revoke = () => reject(new Error('revoked ' + name))
          })
          readers.set(revoke, name)
          try {
            return await Promise.race([work(), stolen])
          } finally {
            readers.delete(revoke)
          }
        },
      ),
    }
    const controlled = [{ id: 'board' }]
    const uncontrolled: { id: string }[] = []
    const clients = {
      matchAll: vi.fn(async ({ includeUncontrolled = false } = {}) =>
        includeUncontrolled ? [...controlled, ...uncontrolled] : [...controlled],
      ),
    }
    const self = {
      location: { origin: 'https://panel.test' },
      BroadcastChannel: channel,
      navigator: { locks },
      clients,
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
    function request(method: string, path: string) {
      const request = new Request(new URL(path, self.location.origin), { method })
      let response: Promise<Response> | undefined
      listeners.get('fetch')?.({
        request,
        respondWith: (result: Promise<Response>) => {
          response = result
        },
      })
      return response ?? network(request)
    }
    return {
      push,
      change,
      showNotification,
      fetch: status,
      caches,
      visible,
      getNotifications,
      request,
      network,
      controlled,
      uncontrolled,
      clients,
      self,
      locks,
    }
  }

  describe('a verified push without a title', () => {
    it('is shown as LoopFactory, still grouped by its tag', async () => {
      const w = worker()
      await w.push({ subscriptionId: 7, body: 'b', url: '/' })
      expect(w.visible[0].close).not.toHaveBeenCalled()
      expect(w.showNotification).toHaveBeenCalledWith(
        'LoopFactory',
        expect.objectContaining({ body: 'b', tag: 'aifactory' }),
      )
    })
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

  it.each(['logout', 'account switch', 'offline'])(
    'never displays the first response while confirmation is pending after a missed message (%s)',
    async (reason) => {
      const w = worker()
      const { pending, finish } = delayedResponse()
      w.fetch.mockReturnValueOnce(pending)
      const done = w.push({ subscriptionId: 7, body: 'previous account' })
      await vi.waitFor(() => expect(w.fetch).toHaveBeenCalledOnce())
      // The page could not signal the worker, and its cleanup snapshot was empty.
      expect(await w.getNotifications()).toEqual([])
      const confirmation = delayedResponse()
      w.fetch.mockReturnValueOnce(confirmation.pending)
      finish(Response.json({ id: 7, allRequests: false }))
      await vi.waitFor(() => expect(w.fetch).toHaveBeenCalledTimes(2))
      expect(w.showNotification).not.toHaveBeenCalled()
      confirmation.finish(
        reason === 'offline'
          ? new Response(null, { status: 503 })
          : Response.json({ id: reason === 'logout' ? null : 8, allRequests: false }),
      )
      await done
      expect(w.showNotification).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['POST', '/api/panel/push/subscribe'],
    ['POST', '/api/panel/push/unsubscribe'],
    ['POST', '/api/requests/push/subscribe'],
    ['POST', '/api/requests/push/unsubscribe'],
    ['POST', '/api/panel/logout'],
    ['POST', '/api/panel/login'],
    ['GET', '/api/panel/auth/github/callback?code=example'],
    ['GET', '/api/panel/auth/google/callback?code=example'],
  ])(
    'invalidates even the last pending check on %s %s without a page message',
    async (method, path) => {
      const w = worker()
      const { pending, finish } = delayedResponse()
      w.fetch
        .mockResolvedValueOnce(Response.json({ id: 7, allRequests: false }))
        .mockReturnValueOnce(pending)
      const old = w.push({ subscriptionId: 7, body: 'previous account' })
      await vi.waitFor(() => expect(w.fetch).toHaveBeenCalledTimes(2))
      const response = await w.request(method, path)
      expect(await response.text()).toBe('session response')
      expect(w.network).toHaveBeenCalledOnce()
      finish(Response.json({ id: 7, allRequests: false }))
      await old
      expect(w.showNotification).not.toHaveBeenCalled()
    },
  )

  it('leaves ordinary requests and other origins alone during verification', async () => {
    const w = worker()
    w.fetch.mockImplementationOnce(async () => {
      await w.request('GET', '/api/panel/login')
      await w.request('POST', '/api/requests/push/status')
      await w.request('POST', 'https://other.example/api/panel/logout')
      return Response.json({ id: 7, allRequests: false })
    })
    await w.push({ subscriptionId: 7, body: 'verified' })
    expect(w.showNotification).toHaveBeenCalledOnce()
  })

  it('keeps the display blocked until overlapping session requests settle, including failures', async () => {
    const w = worker()
    const { pending, finish } = delayedResponse()
    w.network.mockReturnValueOnce(pending).mockRejectedValueOnce(new Error('offline'))
    const logout = w.request('POST', '/api/panel/logout')
    await expect(w.request('POST', '/api/panel/login')).rejects.toThrow('offline')
    await w.push({ subscriptionId: 7, body: 'previous account' })
    expect(w.showNotification).not.toHaveBeenCalled()
    finish(new Response(null))
    await logout
    await w.push({ subscriptionId: 7, body: 'verified' })
    expect(w.showNotification).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'invalidates the final check from an uncontrolled tab when direct messaging fails (signed in %s)',
    async (signedIn) => {
      const channels = new Set<Channel>()
      class Channel {
        onmessage: ((event: { data: unknown }) => void) | null = null
        constructor(readonly name: string) {
          channels.add(this)
        }
        postMessage(data: unknown) {
          for (const other of channels)
            if (other !== this && other.name === this.name) other.onmessage?.({ data })
        }
        close() {
          channels.delete(this)
        }
      }
      const w = worker(Channel)
      const postMessage = vi.fn(() => {
        throw new Error('direct message unavailable')
      })
      vi.stubGlobal('BroadcastChannel', Channel)
      vi.stubGlobal('navigator', {
        serviceWorker: {
          getRegistration: async () => ({
            active: { postMessage },
            getNotifications: w.getNotifications,
          }),
        },
      })
      try {
        const { pending, finish } = delayedResponse()
        w.fetch
          .mockResolvedValueOnce(Response.json({ id: 7, allRequests: false }))
          .mockReturnValueOnce(pending)
        const old = w.push({ subscriptionId: 7, body: 'previous account' })
        await vi.waitFor(() => expect(w.fetch).toHaveBeenCalledTimes(2))
        await refreshPushIdentity(signedIn)
        expect(postMessage).toHaveBeenCalledOnce()
        expect(w.visible).toEqual([])
        finish(Response.json({ id: 7, allRequests: false }))
        await old
        expect(w.showNotification).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it.each([
    { signedIn: false, closed: false },
    { signedIn: true, closed: false },
    { signedIn: false, closed: true },
    { signedIn: true, closed: true },
  ])(
    'rejects a stale final response without either message (signed in $signedIn, tab closed $closed)',
    async ({ signedIn, closed }) => {
      const w = worker()
      const postMessage = vi.fn(() => {
        throw new Error('worker unavailable')
      })
      vi.stubGlobal('BroadcastChannel', undefined)
      vi.stubGlobal('navigator', {
        // When the tab stays open, also exercise a page that cannot reach the lock manager.
        locks: closed ? w.locks : undefined,
        serviceWorker: {
          getRegistration: async () => ({
            active: { postMessage },
            getNotifications: w.getNotifications,
          }),
        },
      })
      try {
        const { pending, finish } = delayedResponse()
        w.fetch
          .mockResolvedValueOnce(Response.json({ id: 7, allRequests: false }))
          .mockReturnValueOnce(pending)
        const old = w.push({ subscriptionId: 7, title: 'Private title', body: 'previous account' })
        await vi.waitFor(() => expect(w.fetch).toHaveBeenCalledTimes(2))
        w.uncontrolled.push({ id: 'signed-out-elsewhere' })
        await refreshPushIdentity(signedIn)
        expect(postMessage).toHaveBeenCalledOnce()
        expect(w.getNotifications).toHaveBeenCalledOnce()
        expect(w.visible).toEqual([])
        if (closed) w.uncontrolled.length = 0
        finish(Response.json({ id: 7, allRequests: false }))
        await old
        expect(w.showNotification).not.toHaveBeenCalled()
        w.uncontrolled.length = 0
        await w.push({ subscriptionId: 7, body: 'new authorization' })
        expect(w.showNotification).toHaveBeenCalledOnce()
        expect(w.showNotification).toHaveBeenCalledWith(
          'LoopFactory',
          expect.objectContaining({ body: 'new authorization' }),
        )
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it('does not start a private display check while an uncontrolled tab can change accounts', async () => {
    const w = worker()
    w.uncontrolled.push({ id: 'other-tab' })
    await w.push({ subscriptionId: 7, body: 'private' })
    expect(w.fetch).not.toHaveBeenCalled()
    expect(w.showNotification).not.toHaveBeenCalled()
    w.uncontrolled.length = 0
    w.controlled.length = 0
    await w.push({ subscriptionId: 7, body: 'verified in background' })
    expect(w.showNotification).toHaveBeenCalledOnce()
  })

  it.each(['missing', 'rejected', 'lost during verification'])(
    'fails closed when client enumeration is %s',
    async (failure) => {
      const w = worker()
      if (failure === 'missing') Reflect.deleteProperty(w.self, 'clients')
      else if (failure === 'rejected')
        w.clients.matchAll.mockRejectedValueOnce(new Error('unavailable'))
      else
        w.fetch
          .mockResolvedValueOnce(Response.json({ id: 7, allRequests: false }))
          .mockImplementationOnce(async () => {
            w.clients.matchAll.mockRejectedValueOnce(new Error('unavailable'))
            return Response.json({ id: 7, allRequests: false })
          })
      await w.push({ subscriptionId: 7, body: 'private' })
      expect(w.showNotification).not.toHaveBeenCalled()
    },
  )

  it('cannot expose private text when the browser denies revocable verification', async () => {
    const w = worker()
    w.locks.request.mockRejectedValueOnce(new Error('denied'))
    await w.push({ subscriptionId: 7, body: 'private' })
    expect(w.showNotification).not.toHaveBeenCalled()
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
