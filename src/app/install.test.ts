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
      expect.objectContaining({ tag: 'aifactory' }),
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
  const reference = { subscriptionId: 7, identity: 'request:1:live' }
  const payload = {
    title: 'Live',
    body: 'Alice — v1',
    tag: 'request-1',
    url: 'https://panel.test/requests',
  }
  function worker(
    response: () => Promise<Response>,
    lock?: (run: () => Promise<void>) => Promise<void>,
  ) {
    const listeners = new Map<string, (event: unknown) => void>()
    const showNotification = vi.fn(async () => undefined)
    const close = vi.fn()
    const fetch = vi.fn(response)
    const device = { endpoint: 'https://fcm.googleapis.com/1', keys: { p256dh: 'a', auth: 'b' } }
    const request = vi.fn((_name: string, run: () => Promise<void>) => (lock ? lock(run) : run()))
    const self = {
      location: { origin: 'https://panel.test' },
      navigator: { locks: { request } },
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, listener),
      registration: {
        showNotification,
        getNotifications: async () => [{ close }],
        pushManager: { getSubscription: async () => ({ toJSON: () => device }) },
      },
    }
    runInNewContext(read('public/sw.js'), { self, URL, fetch, AbortSignal })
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
    return { push, fetch, showNotification, request, device, close, listeners }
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
      (run) => {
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

  it('dismisses a platform display that finishes after revocation', async () => {
    let finish!: () => void
    let revoke!: (error: Error) => void
    let callback!: Promise<void>
    const w = worker(
      async () => Response.json(payload),
      (run) => {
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
