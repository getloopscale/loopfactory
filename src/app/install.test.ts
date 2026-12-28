import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import { describe, expect, it, vi } from 'vitest'
import { changePushIdentity } from './lib/push-identity'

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

describe('a push without a title', () => {
  it('is shown as LoopFactory, still grouped by its tag', async () => {
    const listeners = new Map<string, (event: unknown) => void>()
    const showNotification = vi.fn(async () => undefined)
    const self = {
      location: { origin: 'https://panel.test' },
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, listener),
      registration: { showNotification },
    }
    runInNewContext(read('public/sw.js'), { self, URL })
    let done: Promise<unknown> = Promise.resolve()
    listeners.get('push')!({
      data: { json: () => ({ body: 'b', url: '/' }) },
      waitUntil: (promise: Promise<unknown>) => (done = promise),
    })
    await done
    expect(showNotification).toHaveBeenCalledWith(
      'LoopFactory',
      expect.objectContaining({ tag: 'loopfactory' }),
    )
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

describe('private push display', () => {
  const reference = { subscriptionId: 7, deliveryId: 31 }
  const payload = {
    title: 'Live',
    body: 'Alice — v1',
    tag: 'request-1',
    url: 'https://panel.test/requests',
  }
  function receipts() {
    const entries = new Map<RequestInfo | URL, Response>()
    return {
      names: new Set<string>(),
      match: vi.fn(async (key: RequestInfo | URL) => entries.get(key)?.clone()),
      put: vi.fn(async (key: RequestInfo | URL, value: Response) => {
        entries.set(key, value)
      }),
      delete: vi.fn(async (key: RequestInfo | URL) => entries.delete(key)),
    }
  }
  function worker(
    response: () => Promise<Response>,
    lock?: (run: () => Promise<void>, name: string) => Promise<void>,
    cache: (Partial<Cache> & { names?: Set<string> }) | null = receipts(),
    locks = true,
  ) {
    const listeners = new Map<string, (event: unknown) => void>()
    const showNotification = vi.fn(
      async (_title: string, _options: NotificationOptions) => undefined,
    )
    const close = vi.fn()
    const fetch = vi.fn((_request: string | Request, _init?: RequestInit) => response())
    const device = { endpoint: 'https://fcm.googleapis.com/1', keys: { p256dh: 'a', auth: 'b' } }
    const request = vi.fn((_name: string, run: () => Promise<void>) =>
      lock ? lock(run, _name) : run(),
    )
    const getNotifications = vi.fn(async () => [{ close, data: {} as Record<string, unknown> }])
    const self = {
      location: { origin: 'https://panel.test' },
      caches: cache && {
        open: async (name: string) => {
          cache.names?.add(name)
          return cache
        },
        has: async (name: string) => cache.names?.has(name),
        delete: async (name: string) => cache.names?.delete(name),
      },
      navigator: { locks: locks ? { request } : undefined },
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, listener),
      registration: {
        showNotification,
        getNotifications,
        pushManager: { getSubscription: async () => ({ toJSON: () => device }) },
      },
    }
    runInNewContext(read('public/sw.js'), { self, URL, fetch, AbortSignal, Response })
    function push(data: unknown = reference) {
      let done!: Promise<unknown>
      listeners.get('push')!({
        data: { json: () => data },
        waitUntil: (promise: Promise<unknown>) => {
          done = promise
        },
      })
      return done
    }
    return { push, fetch, showNotification, request, device, close, listeners, getNotifications }
  }

  it('obtains the current item with the actual device under the session lock, without any tabs or identity cache', async () => {
    const w = worker(async () => Response.json(payload))
    await w.push({ ...reference, body: 'stale' })
    expect(w.request).toHaveBeenCalledWith('loopfactory-push-session', expect.any(Function))
    expect(w.fetch).toHaveBeenCalledWith(
      '/api/requests',
      expect.objectContaining({
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ push: 'display', ...reference, device: w.device }),
      }),
    )
    expect(w.showNotification).toHaveBeenCalledWith(
      'Live',
      expect.objectContaining({ body: payload.body }),
    )
  })

  it.each([401, 403, 503])(
    'does not display an unverified notification after a %i response',
    async (status) => {
      const w = worker(async () => Response.json(payload, { status }))
      await w.push({ ...reference, ...payload })
      expect(w.showNotification).not.toHaveBeenCalled()
    },
  )

  it.each(['503', 'timeout', 'offline'])(
    'retries %s and acknowledges once the platform has displayed the item',
    async (failure) => {
      const w = worker(async () => Response.json(payload))
      w.fetch.mockImplementationOnce(async () => {
        if (failure === '503') return new Response(null, { status: 503 })
        throw new Error(failure)
      })
      await w.push()
      expect(w.showNotification).toHaveBeenCalledOnce()
      expect(w.fetch).toHaveBeenCalledTimes(3)
      expect(w.fetch).toHaveBeenLastCalledWith(
        '/api/requests',
        expect.objectContaining({
          body: JSON.stringify({ push: 'ack', ...reference, device: w.device }),
        }),
      )
    },
  )

  it('retries an acknowledgement without displaying twice after a lost response', async () => {
    const w = worker(async () => {
      throw new Error('offline')
    })
    w.fetch.mockResolvedValueOnce(Response.json(payload))
    await w.push()
    expect(w.showNotification).toHaveBeenCalledOnce()
    w.fetch.mockResolvedValue(Response.json({ ok: true }))
    await w.push()
    expect(w.showNotification).toHaveBeenCalledOnce()
    expect(w.fetch).toHaveBeenLastCalledWith(
      '/api/requests',
      expect.objectContaining({
        body: JSON.stringify({ push: 'ack', ...reference, device: w.device }),
      }),
    )
  })

  it('keeps a second display suppressed if storage is evicted before acknowledgement', async () => {
    const cache = receipts()
    const w = worker(
      async () => {
        throw new Error('offline')
      },
      undefined,
      cache,
    )
    w.fetch.mockResolvedValueOnce(Response.json(payload))
    await w.push()
    cache.match.mockResolvedValue(undefined)
    w.getNotifications.mockResolvedValue([])
    w.fetch.mockResolvedValue(Response.json(payload))
    await w.push()
    expect(w.showNotification).toHaveBeenCalledOnce()
    expect(w.fetch).toHaveBeenLastCalledWith(
      '/api/requests',
      expect.objectContaining({
        body: JSON.stringify({ push: 'ack', ...reference, device: w.device }),
      }),
    )
  })

  it('never acknowledges a failed platform display', async () => {
    const w = worker(async () => Response.json(payload))
    w.showNotification.mockRejectedValueOnce(new Error('unavailable'))
    await w.push()
    expect(w.fetch).toHaveBeenCalledOnce()
    await w.push()
    expect(w.showNotification).toHaveBeenCalledTimes(2)
  })

  it('does not acknowledge a failed display on restart when deleting its reservation fails', async () => {
    const cache = receipts()
    cache.delete.mockRejectedValue(new Error('deletion failed'))
    const first = worker(async () => Response.json(payload), undefined, cache)
    first.showNotification.mockRejectedValueOnce(new Error('display rejected'))
    await first.push()
    const next = worker(async () => Response.json(payload), undefined, cache)
    await next.push()
    expect(next.showNotification).toHaveBeenCalledWith(
      'Live',
      expect.objectContaining({ body: payload.body }),
    )
    expect(next.fetch).toHaveBeenCalledWith(
      '/api/requests',
      expect.objectContaining({
        body: JSON.stringify({ push: 'display', ...reference, device: next.device }),
      }),
    )
  })

  it('retries after restart when display, deletion and replacement all fail', async () => {
    const cache = receipts()
    cache.delete.mockRejectedValue(new Error('deletion failed'))
    const first = worker(async () => Response.json(payload), undefined, cache)
    first.showNotification.mockImplementationOnce(async () => {
      cache.put.mockRejectedValue(new Error('replacement failed'))
      throw new Error('display rejected')
    })
    await first.push()
    expect(first.fetch).toHaveBeenCalledOnce()
    cache.put.mockReset()
    const next = worker(async () => Response.json(payload), undefined, cache)
    next.getNotifications.mockResolvedValue([])
    await next.push()
    expect(next.showNotification).toHaveBeenCalledOnce()
    expect(next.fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).push)).toEqual([
      'display',
      'ack',
    ])
  })

  it('rechecks a legacy reservation left before display', async () => {
    const cache = receipts()
    await cache.put('/push-receipts/7/31', new Response('1'))
    const next = worker(async () => Response.json(payload), undefined, cache)
    await next.push()
    expect(next.showNotification).toHaveBeenCalledOnce()
  })

  it('remembers success if receipt replacement and both acknowledgements fail', async () => {
    const cache = receipts()
    const first = worker(async () => new Response(null, { status: 503 }), undefined, cache)
    first.fetch.mockResolvedValueOnce(Response.json(payload))
    first.showNotification.mockImplementationOnce(async () => {
      cache.put.mockRejectedValue(new Error('replacement failed'))
      return undefined
    })
    await first.push()
    expect(first.fetch).toHaveBeenCalledTimes(3)
    const next = worker(async () => Response.json({ ok: true }), undefined, cache)
    next.getNotifications.mockResolvedValue([])
    await next.push()
    expect(next.showNotification).not.toHaveBeenCalled()
    expect(next.fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(String(next.fetch.mock.calls[0]?.[1]?.body)).push).toBe('ack')
    expect(cache.names.size).toBe(1)
  })

  it('never treats a generic fallback as successful delivery of private content', async () => {
    const w = worker(async () => Response.json(payload))
    w.getNotifications.mockResolvedValue([
      { close: vi.fn(), data: { receipt: '/push-receipts/7/31', url: '/' } },
    ])
    await w.push()
    expect(w.showNotification).toHaveBeenCalledWith(
      'Live',
      expect.objectContaining({ body: payload.body }),
    )
  })

  it('does not consume a Live notification when the redeemed body is missing', async () => {
    const w = worker(async () => Response.json({ ...payload, body: undefined }))
    await w.push()
    expect(w.showNotification).not.toHaveBeenCalled()
    expect(w.fetch).toHaveBeenCalledOnce()
  })

  it('waits for a sign-in still changing the cookie under the display lock before redeeming', async () => {
    let change!: () => void
    const changing = new Promise<void>((resolve) => {
      change = resolve
    })
    let old = true
    const w = worker(
      async () => (old ? Response.json(payload) : new Response(null, { status: 403 })),
      async (run, name) => {
        if (name === 'loopfactory-push-display') await changing
        return run()
      },
    )
    const done = w.push()
    await new Promise((resolve) => setTimeout(resolve, 0))
    old = false
    change()
    await done
    expect(w.showNotification).not.toHaveBeenCalled()
  })

  it.each(['full', 'unavailable'] as const)(
    'defers delivery when receipt storage is %s, even across dismissal and restart',
    async (failure) => {
      const cache = receipts()
      cache.put.mockRejectedValue(new Error('storage full'))
      const broken = failure === 'full' ? cache : null
      for (let i = 0; i < 2; i++) {
        const w = worker(
          async () => {
            throw new Error('acknowledgement offline')
          },
          undefined,
          broken,
        )
        w.fetch.mockResolvedValueOnce(Response.json(payload))
        w.getNotifications.mockResolvedValue([])
        await w.push()
        expect(w.showNotification).not.toHaveBeenCalled()
        expect(
          w.fetch.mock.calls.some(([, init]) => JSON.parse(String(init?.body)).push === 'ack'),
        ).toBe(false)
      }
      const restored = worker(async () => Response.json(payload))
      await restored.push()
      expect(restored.showNotification).toHaveBeenCalledWith(
        'Live',
        expect.objectContaining({ body: 'Alice — v1' }),
      )
    },
  )

  it('remembers a dismissed delivery across a worker restart when both acknowledgements fail', async () => {
    const cache = receipts()
    const first = worker(
      async () => {
        throw new Error('offline')
      },
      undefined,
      cache,
    )
    first.fetch.mockResolvedValueOnce(Response.json(payload))
    await first.push()
    expect(first.showNotification).toHaveBeenCalledOnce()
    expect(cache.put).toHaveBeenCalledBefore(first.showNotification)
    const next = worker(async () => Response.json({ ok: true }), undefined, cache)
    next.getNotifications.mockResolvedValue([])
    await next.push()
    expect(next.showNotification).not.toHaveBeenCalled()
    expect(next.fetch).toHaveBeenCalledWith(
      '/api/requests',
      expect.objectContaining({
        body: JSON.stringify({ push: 'ack', ...reference, device: next.device }),
      }),
    )
  })

  it.each(['Live', 'owner inbox', 'owner alert', 'owner test'])(
    'leaves %s pending without Web Locks',
    async (title) => {
      const cache = receipts()
      const w = worker(async () => Response.json({ ...payload, title }), undefined, cache, false)
      await w.push()
      expect(w.fetch).not.toHaveBeenCalled()
      expect(w.showNotification).not.toHaveBeenCalled()
      expect(cache.put).not.toHaveBeenCalled()
      const restored = worker(async () => Response.json({ ...payload, title }), undefined, cache)
      await restored.push()
      expect(restored.showNotification).toHaveBeenCalledWith(
        title,
        expect.objectContaining({ body: payload.body }),
      )
    },
  )

  it('recognizes a visible receipt from an earlier worker even when storage failed', async () => {
    const cache = {
      match: vi.fn(async () => undefined),
      put: vi.fn().mockRejectedValue(new Error('full')),
      delete: vi.fn().mockRejectedValue(new Error('denied')),
    }
    const next = worker(async () => Response.json(payload), undefined, cache)
    next.getNotifications.mockResolvedValue([
      { close: vi.fn(), data: { receipt: '/push-receipts/7/31' } },
    ])
    await next.push()
    expect(next.showNotification).not.toHaveBeenCalled()
    expect(next.fetch).toHaveBeenCalledWith(
      '/api/requests',
      expect.objectContaining({
        body: JSON.stringify({ push: 'ack', ...reference, device: next.device }),
      }),
    )
  })

  it('uses a persisted receipt only to acknowledge a duplicate, even when deletion fails', async () => {
    const cache = {
      match: vi.fn().mockResolvedValue(new Response(null, { status: 201 })),
      delete: vi.fn().mockRejectedValue(new Error('denied')),
    }
    const w = worker(async () => Response.json({ ok: true }), undefined, cache)
    await w.push()
    expect(w.showNotification).not.toHaveBeenCalled()
    expect(cache.delete).toHaveBeenCalledOnce()
    expect(w.fetch).toHaveBeenCalledWith(
      '/api/requests',
      expect.objectContaining({
        body: JSON.stringify({ push: 'ack', ...reference, device: w.device }),
      }),
    )
  })

  it('never uses the private contents of a legacy delayed push', async () => {
    const w = worker(async () => Response.json(payload))
    await w.push(payload)
    expect(w.showNotification).toHaveBeenCalledWith(
      'LoopFactory',
      expect.objectContaining({ body: '', data: { url: '/' } }),
    )
  })

  it('ignores a delayed authorization after lock revocation, even if the callback continues', async () => {
    let release!: (response: Response) => void
    let revoke!: (reason: Error) => void
    let callback!: Promise<void>
    const w = worker(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
      (run, name) => {
        if (name !== 'loopfactory-push-session') return run()
        callback = run()
        return new Promise((_, reject) => {
          revoke = reject
        })
      },
    )
    const done = w.push()
    await vi.waitFor(() => expect(w.fetch).toHaveBeenCalledOnce())
    revoke(new Error('revoked'))
    await done
    release(Response.json(payload))
    await callback
    expect(w.showNotification).not.toHaveBeenCalled()
  })

  it.each([
    ['OAuth', 'session'],
    ['token login', 'session'],
    ['logout', 'session'],
    ['OAuth', 'display'],
    ['token login', 'display'],
    ['logout', 'display'],
  ])(
    'blocks %s after %s lock revocation until private display settles',
    async (path, revokedLock) => {
      let finish!: () => void
      let revoke!: (error: Error) => void
      const held = new Map<string, Promise<void>>()
      let first = true
      let changed = false
      let exposed = false
      const w = worker(
        async () => Response.json(payload),
        (run, name) => {
          const prior = held.get(name) ?? Promise.resolve()
          const job = prior.then(run)
          if (first && name === 'loopfactory-push-' + revokedLock) {
            first = false
            const revoked = new Promise<void>((_, reject) => {
              revoke = reject
            })
            const result = Promise.race([job, revoked])
            held.set(
              name,
              result.catch(() => undefined),
            )
            return result
          }
          held.set(
            name,
            job.catch(() => undefined),
          )
          return job
        },
      )
      w.showNotification.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        exposed = changed
        return undefined
      })
      const done = w.push()
      await vi.waitFor(() => expect(w.showNotification).toHaveBeenCalledOnce())
      revoke(new Error('revoked'))
      const change = async () => {
        changed = true
      }
      vi.stubGlobal('navigator', {
        locks: { request: w.request },
        serviceWorker: { getRegistration: async () => ({ getNotifications: async () => [] }) },
      })
      try {
        let switching!: Promise<unknown>
        if (path === 'OAuth') {
          w.fetch.mockImplementation(async (request) => {
            if (typeof request !== 'string') await change()
            return Response.json({ ok: true })
          })
          w.listeners.get('fetch')!({
            request: { url: 'https://panel.test/api/panel/auth/github/callback' },
            respondWith: (job: Promise<unknown>) => {
              switching = job
            },
          })
        } else switching = changePushIdentity(change)
        await new Promise((resolve) => setTimeout(resolve, 0))
        finish()
        await Promise.all([done, switching])
        expect(changed).toBe(true)
        expect(exposed).toBe(false)
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it('dismisses a platform display that finishes after revocation', async () => {
    let finish!: () => void
    let revoke!: (error: Error) => void
    let callback!: Promise<void>
    const w = worker(
      async () => Response.json(payload),
      (run, name) => {
        if (name !== 'loopfactory-push-session') return run()
        callback = run()
        return new Promise((_, reject) => {
          revoke = reject
        })
      },
    )
    w.showNotification.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      return undefined
    })
    const done = w.push()
    await vi.waitFor(() => expect(w.showNotification).toHaveBeenCalledOnce())
    revoke(new Error('revoked'))
    await Promise.resolve()
    finish()
    await done
    await callback
    expect(w.close).toHaveBeenCalledOnce()
  })

  it('serializes OAuth callback navigation and closes existing notifications before the cookie changes', async () => {
    const w = worker(async () => Response.json({}))
    let done!: Promise<unknown>
    w.listeners.get('fetch')!({
      request: { url: 'https://panel.test/api/panel/auth/github/callback?code=1' },
      respondWith: (p: Promise<unknown>) => {
        done = p
      },
    })
    await done
    expect(w.request).toHaveBeenCalledWith('loopfactory-push-session', expect.any(Function))
    expect(w.close).toHaveBeenCalledBefore(w.fetch)
  })
})
