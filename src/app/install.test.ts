import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import { describe, expect, it, vi } from 'vitest'

const root = join(__dirname, '..', '..')
const read = (file: string) => readFileSync(join(root, file), 'utf8')

/** A window the worker can find: where it is, and whether it was focused or sent elsewhere. */
const windowAt = (url: string) => ({ url, focus: vi.fn(async () => 'focused'), navigate: vi.fn() })

/** Runs the worker with fake clients and clicks a notification that links to `url`. */
async function click(url: string, windows: ReturnType<typeof windowAt>[], binding = 3) {
  const listeners = new Map<string, (event: unknown) => void>()
  const openWindow = vi.fn(async () => 'opened')
  const self = {
    location: { origin: 'https://panel.test' },
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    registration: { pushManager: { getSubscription: async () => ({ toJSON: () => ({}) }) } },
    clients: { matchAll: async () => windows, openWindow },
  }
  runInNewContext(read('public/sw.js'), {
    self,
    URL,
    setTimeout,
    clearTimeout,
    fetch: async () => Response.json({ subscribed: true, id: 3, allRequests: false }),
  })
  let done: Promise<unknown> = Promise.resolve()
  listeners.get('notificationclick')!({
    notification: { close: vi.fn(), data: { url, binding } },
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
    runInNewContext(read('public/sw.js'), { self, URL, setTimeout, clearTimeout })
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

it('opens only the root for a stale notification', async () => {
  const { openWindow } = await click('/tasks/4', [], 2)
  expect(openWindow).toHaveBeenCalledWith('/')
})

function worker(visible: { data: { binding: number }; close: () => void }[] = []) {
  const listeners = new Map<string, (event: unknown) => void>()
  const showNotification = vi.fn(async (_title: string, _options: NotificationOptions) => undefined)
  const fetch = vi.fn()
  const unsubscribe = vi.fn()
  const self = {
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    registration: {
      showNotification,
      getNotifications: async () => visible,
      pushManager: {
        getSubscription: async () => ({ toJSON: () => ({ endpoint: 'device' }), unsubscribe }),
      },
    },
  }
  const caches = {
    open: vi.fn().mockRejectedValue(new Error('cannot replace')),
    delete: vi.fn().mockRejectedValue(new Error('cannot delete')),
  }
  runInNewContext(read('public/sw.js'), { self, URL, fetch, caches, setTimeout, clearTimeout })
  const push = async (requiresPm = false) => {
    let done = Promise.resolve()
    listeners.get('push')!({
      data: {
        json: () => ({
          title: 'Private',
          body: 'Secret',
          url: '/requests',
          tag: 'private',
          binding: 4,
          requiresPm,
        }),
      },
      waitUntil: (p: Promise<void>) => {
        done = p
      },
    })
    await done
    return showNotification.mock.calls.at(-1)
  }
  return {
    fetch,
    push,
    unsubscribe,
    showNotification,
    update: (type: string, id: number, allRequests: unknown = false) =>
      listeners.get('message')!({ data: { type, id, allRequests } }),
    change: (bindings: { id: number; allRequests: boolean }[] = []) =>
      listeners.get('message')!({ data: { type: 'push-session-changed', bindings } }),
  }
}

it('shows private content only after a fresh matching check, even when cache storage fails', async () => {
  const { fetch, push, unsubscribe } = worker()
  const valid = () => Response.json({ subscribed: true, id: 4, allRequests: false })
  fetch
    .mockResolvedValueOnce(valid())
    .mockResolvedValueOnce(Response.json({ subscribed: true, id: 5, allRequests: false }))
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(valid())
    .mockResolvedValueOnce(valid())
  expect((await push())?.[0]).toBe('Private')
  for (let i = 0; i < 6; i++) {
    const result = await push(i === 5)
    expect(result).toEqual([
      'LoopFactory',
      expect.objectContaining({
        body: '',
        tag: 'aifactory',
        data: expect.objectContaining({ url: '/' }),
      }),
    ])
  }
  expect((await push())?.[0]).toBe('Private')
  expect(unsubscribe).not.toHaveBeenCalled()
})

it.each([
  ['push-binding-saved', 5, 'LoopFactory'],
  ['push-binding-saved', 4, 'LoopFactory'],
  ['push-binding-saved', 3, 'Private'],
  ['push-binding-removed', 4, 'LoopFactory'],
  ['push-binding-removed', 3, 'Private'],
] as const)('applies %s for binding %i to pending PM checks', async (type, id, title) => {
  const { fetch, push, update } = worker()
  fetch.mockImplementation(async () => {
    update(type, id)
    return Response.json({ subscribed: true, id: 4, allRequests: true })
  })
  expect((await push(true))?.[0]).toBe(title)
})

it('does not let a malformed saved scope preserve an in-flight PM notification', async () => {
  const { fetch, push, update } = worker()
  fetch.mockImplementation(async () => {
    update('push-binding-saved', 4, 'false')
    return Response.json({ subscribed: true, id: 4, allRequests: true })
  })
  expect((await push(true))?.[0]).toBe('LoopFactory')
})

it('invalidates a successful check that was in flight at sign-out', async () => {
  const { fetch, push, change } = worker()
  fetch.mockImplementation(async () => {
    change()
    return Response.json({ subscribed: true, id: 4, allRequests: false })
  })
  expect((await push())?.[0]).toBe('LoopFactory')
})

it('falls back to a generic notification when status never resolves and recovers on the next push', async () => {
  vi.useFakeTimers()
  try {
    const { fetch, push } = worker()
    fetch
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(Response.json({ subscribed: true, id: 4, allRequests: false }))
    const shown = vi.fn()
    void push().then(shown)
    await vi.advanceTimersByTimeAsync(5000)
    expect(shown).toHaveBeenCalledWith(['LoopFactory', expect.objectContaining({ body: '' })])
    expect((await push())?.[0]).toBe('Private')
  } finally {
    vi.useRealTimers()
  }
})

it('closes late worker notifications independently if the session changed during display', async () => {
  const close = vi.fn()
  const { showNotification, change, fetch, push } = worker([
    {
      data: { binding: 4 },
      close: () => {
        throw new Error('gone')
      },
    },
    { data: { binding: 4 }, close },
  ])
  fetch.mockResolvedValueOnce(Response.json({ subscribed: true, id: 4, allRequests: false }))
  showNotification.mockImplementationOnce(async () => {
    change()
    return undefined
  })
  await push()
  expect(close).toHaveBeenCalled()
})

it('keeps an owner push being verified while another owner window opens', async () => {
  const { fetch, push, change } = worker()
  fetch.mockImplementation(async () => {
    change([{ id: 4, allRequests: false }])
    return Response.json({ subscribed: true, id: 4, allRequests: false })
  })
  expect((await push())?.[0]).toBe('Private')
})
it('keeps an owner notification being displayed during an ordinary load', async () => {
  const close = vi.fn()
  const { fetch, push, change, showNotification } = worker([{ data: { binding: 4 }, close }])
  fetch.mockResolvedValueOnce(Response.json({ subscribed: true, id: 4, allRequests: false }))
  showNotification.mockImplementationOnce(async () => {
    change([{ id: 4, allRequests: false }])
    return undefined
  })
  await push()
  expect(close).not.toHaveBeenCalled()
})

it('does not allow a malformed scope to preserve an in-flight PM notification', async () => {
  const { fetch, push, change } = worker()
  fetch.mockImplementation(async () => {
    change([{ id: 4, allRequests: 'false' }] as never)
    return Response.json({ subscribed: true, id: 4, allRequests: true })
  })
  expect((await push(true))?.[0]).toBe('LoopFactory')
})
