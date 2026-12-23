// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { en } from '../lib/copy/en'

import {
  BoardNotifications,
  keepOnlyOwnSubscription,
  PushNotifications,
  RETRY_MS,
} from './PushNotifications'

const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) =>
      path.endsWith('/key')
        ? answer({ configured: false })
        : answer({ configured: false, devices: [] }),
    ),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('PushNotifications', () => {
  it('says it is not configured, with no button to turn it on', async () => {
    render(<PushNotifications />)
    await waitFor(() => expect(screen.getByText(en.setup.push.notConfigured)).toBeTruthy())
    expect(screen.queryByText(en.setup.push.turnOn)).toBeNull()
    expect(screen.getByText(en.setup.push.notConfiguredHelp)).toBeTruthy()
  })

  it('says the browser cannot receive them when it has no push support', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) =>
        path.endsWith('/key')
          ? answer({ configured: true, publicKey: 'AAAA' })
          : answer({
              configured: true,
              devices: [{ id: 1, label: 'Chrome on Linux', createdAt: 'x', lastSuccessAt: null }],
            }),
      ),
    )
    render(<PushNotifications />)
    await waitFor(() => expect(screen.getByText(en.setup.push.unsupported)).toBeTruthy())
    expect(screen.getByText('Chrome on Linux')).toBeTruthy()
    expect(screen.getByText(en.setup.push.remove)).toBeTruthy()
  })
})

describe('PushNotifications in a browser that receives them', () => {
  const device = { id: 7, label: 'Chrome on Linux', createdAt: 'x', lastSuccessAt: null }
  const subscription = {
    endpoint: 'https://push.example/abc',
    toJSON: () => ({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn(async (): Promise<boolean> => {
      if (current === subscription) current = null
      return true
    }),
  }
  /** The subscription another sign-in made on this browser. */
  const other = {
    endpoint: 'https://push.example/other',
    toJSON: () => ({ endpoint: 'https://push.example/other', keys: { p256dh: 'q', auth: 'b' } }),
    unsubscribe: vi.fn(async (): Promise<boolean> => {
      if (current === other) current = null
      return true
    }),
  }
  /** Runs while the server removes, before it answers: another sign-in may subscribe meanwhile. */
  let duringRemoval: () => void
  let current: typeof subscription | null
  let posted: { path: string; body: unknown }[]
  /** Whether the server holds this browser's subscription as the owner's. */
  let owners: boolean
  /** Whether the sign-in that made `other` is the one signed in now: one browser shares its cookies across tabs. */
  let otherSignedIn: boolean
  const writes = () => posted.filter((p) => !p.path.endsWith('/status'))
  const subscribe = vi.fn(async (_options: { applicationServerKey: Uint8Array }) => {
    current = subscription
    return subscription
  })

  /** A browser with a service worker, a push manager and the permission it answers with. */
  function browser(permission: NotificationPermission, asked: NotificationPermission = 'granted') {
    vi.stubGlobal('Notification', { permission, requestPermission: vi.fn(async () => asked) })
    vi.stubGlobal('PushManager', class {})
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve({
          pushManager: { getSubscription: async () => current, subscribe },
        }),
      },
    })
  }

  beforeEach(() => {
    current = null
    posted = []
    owners = false
    otherSignedIn = false
    duringRemoval = () => {}
    subscribe.mockClear()
    subscription.unsubscribe.mockClear()
    other.unsubscribe.mockClear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posted.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined })
          if (path.endsWith('/status'))
            return answer({
              subscribed: init.body?.toString().includes(other.endpoint) ? otherSignedIn : owners,
            })
          if (path.endsWith('/subscribe')) owners = true
          if (path.endsWith('/unsubscribe')) {
            const removed = owners
            owners = false
            duringRemoval()
            return answer({ ok: true, removed })
          }
          return answer(path.endsWith('/test') ? { sent: 1 } : {})
        }
        return path.endsWith('/key')
          ? answer({ configured: true, publicKey: 'AQID' })
          : answer({ configured: true, devices: [device] })
      }),
    )
  })
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it('subscribes this device with the public key and sends the subscription to the server', async () => {
    browser('default')
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOn }))
    await screen.findByRole('button', { name: en.setup.push.turnOff })
    expect([...subscribe.mock.calls[0]![0].applicationServerKey]).toEqual([1, 2, 3])
    expect(writes()).toEqual([{ path: '/api/panel/push/subscribe', body: subscription.toJSON() }])
  })

  it('subscribes nothing when the owner refuses the permission', async () => {
    browser('default', 'denied')
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOn }))
    await waitFor(() => expect(Notification.requestPermission).toHaveBeenCalled())
    await screen.findByRole('button', { name: en.setup.push.turnOn })
    expect(subscribe).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  it('says the browser blocks them, with no button to turn them on', async () => {
    browser('denied')
    render(<PushNotifications />)
    await screen.findByText(en.setup.push.denied)
    expect(screen.queryByRole('button', { name: en.setup.push.turnOn })).toBeNull()
  })

  it('sends a test from a subscribed device and says how many devices got it', async () => {
    browser('granted')
    current = subscription
    owners = true
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.sendTest }))
    await waitFor(() => expect(writes().map((p) => p.path)).toEqual(['/api/panel/push/test']))
    expect((await screen.findByRole('status')).textContent).toBe(en.setup.push.testResult(1))
  })

  it('turns a subscribed device off on the server and in the browser', async () => {
    browser('granted')
    current = subscription
    owners = true
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOff }))
    await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledTimes(1))
    expect(writes()).toEqual([
      { path: '/api/panel/push/unsubscribe', body: { endpoint: subscription.endpoint } },
    ])
  })

  it("drops a person's subscription on this browser as soon as the owner's page reads it, with nothing clicked (#1196)", async () => {
    browser('granted')
    current = other
    render(<PushNotifications />)
    expect(await screen.findByRole('button', { name: en.setup.push.turnOn })).toBeTruthy()
    await waitFor(() => expect(other.unsubscribe).toHaveBeenCalledTimes(1))
    expect(current).toBeNull()
    expect(writes()).toEqual([])
  })

  it("counts a person's subscription on this browser as off, and replaces it with one of the owner's own (#1196)", async () => {
    browser('granted')
    current = other
    render(<PushNotifications />)
    expect(await screen.findByRole('button', { name: en.setup.push.turnOn })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.setup.push.sendTest })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.setup.push.turnOn }))
    await screen.findByRole('button', { name: en.setup.push.turnOff })
    // The person's endpoint and keys are dropped: nothing queued for them can reach the browser.
    expect(other.unsubscribe).toHaveBeenCalledTimes(1)
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(writes()).toEqual([{ path: '/api/panel/push/subscribe', body: subscription.toJSON() }])
  })

  it('leaves a subscription made while the removal was answered (#1196)', async () => {
    browser('granted')
    current = subscription
    owners = true
    render(<PushNotifications />)
    const off = await screen.findByRole('button', { name: en.setup.push.turnOff })
    // A person subscribes this browser before the owner's removal answers.
    duringRemoval = () => {
      current = other
      otherSignedIn = true
    }
    fireEvent.click(off)
    await screen.findByRole('button', { name: en.setup.push.turnOff })
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(other.unsubscribe).not.toHaveBeenCalled()
  })

  it('drops on its next read a subscription the server no longer holds of the owner (#1196)', async () => {
    browser('granted')
    current = subscription
    owners = true
    render(<PushNotifications />)
    const off = await screen.findByRole('button', { name: en.setup.push.turnOff })
    // A person took this browser after the page loaded.
    owners = false
    fireEvent.click(off)
    await waitFor(() =>
      expect(writes().map((p) => p.path)).toEqual(['/api/panel/push/unsubscribe']),
    )
    await screen.findByRole('button', { name: en.setup.push.turnOn })
    // Not removed by the turn-off, which the server refused, but by the read after it: not this sign-in's.
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('leaves a subscription another sign-in made while the owner was asked for the permission (#1196)', async () => {
    browser('default')
    vi.stubGlobal('Notification', {
      permission: 'default',
      requestPermission: vi.fn(async () => {
        current = other
        otherSignedIn = true
        return 'granted'
      }),
    })
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOn }))
    await waitFor(() => expect(Notification.requestPermission).toHaveBeenCalled())
    await waitFor(() => expect(posted.filter((p) => p.path.endsWith('/status'))).toHaveLength(1))
    await screen.findByRole('button', { name: en.setup.push.turnOff })
    expect(other.unsubscribe).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  it('sends nor drops a subscription the browser got after the control read it (#1196)', async () => {
    browser('granted')
    current = subscription
    owners = true
    render(<PushNotifications />)
    const off = await screen.findByRole('button', { name: en.setup.push.turnOff })
    // Another sign-in replaced the browser's subscription with one of its own in another tab.
    current = other
    otherSignedIn = true
    owners = false
    fireEvent.click(off)
    await screen.findByRole('button', { name: en.setup.push.turnOff })
    expect(writes()).toEqual([])
    expect(other.unsubscribe).not.toHaveBeenCalled()
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  })

  it('removes a device of the list by its id', async () => {
    browser('granted')
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.remove }))
    await waitFor(() =>
      expect(writes()).toEqual([{ path: '/api/panel/push/unsubscribe', body: { id: 7 } }]),
    )
  })

  it('shows what the server answered when a request fails', async () => {
    browser('granted')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'no key' }), { status: 500 })),
    )
    render(<PushNotifications />)
    expect((await screen.findByRole('status')).textContent).not.toBe('')
    expect(screen.getByRole('button', { name: en.setup.push.turnOn })).toBeTruthy()
  })
})

describe('BoardNotifications (#1196)', () => {
  const subscription = {
    endpoint: 'https://push.example/abc',
    toJSON: () => ({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn(async (): Promise<boolean> => {
      if (current === subscription) current = null
      return true
    }),
  }
  /** The subscription another sign-in made on this browser. */
  const other = {
    endpoint: 'https://push.example/other',
    toJSON: () => ({ endpoint: 'https://push.example/other', keys: { p256dh: 'q', auth: 'b' } }),
    unsubscribe: vi.fn(async (): Promise<boolean> => {
      if (current === other) current = null
      return true
    }),
  }
  /** Runs while the server removes, before it answers: another sign-in may subscribe meanwhile. */
  let duringRemoval: () => void
  /** Runs while the server is asked about a subscription, before it answers. */
  let duringStatus: () => void
  let current: typeof subscription | null
  let posted: { path: string; body: unknown }[]
  let theirs: boolean
  /** Whether the sign-in that made `other` is the one signed in now: one browser shares its cookies across tabs. */
  let otherSignedIn: boolean
  let everyRequest: boolean
  const subscribe = vi.fn(async () => {
    current = subscription
    return subscription
  })

  beforeEach(() => {
    current = null
    posted = []
    theirs = false
    otherSignedIn = false
    everyRequest = false
    duringRemoval = () => {}
    duringStatus = () => {}
    subscribe.mockClear()
    subscription.unsubscribe.mockClear()
    other.unsubscribe.mockClear()
    vi.stubGlobal('Notification', {
      permission: 'granted',
      requestPermission: vi.fn(async () => 'granted'),
    })
    vi.stubGlobal('PushManager', class {})
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve({
          pushManager: { getSubscription: async () => current, subscribe },
        }),
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const body = init.body ? JSON.parse(String(init.body)) : undefined
          posted.push({ path, body })
          if (path.endsWith('/status')) {
            const asked = body?.endpoint
            duringStatus()
            return answer({
              subscribed: asked === other.endpoint ? otherSignedIn : theirs,
            })
          }
          if (path.endsWith('/subscribe')) theirs = true
          if (path.endsWith('/unsubscribe')) {
            const removed = theirs
            theirs = false
            duringRemoval()
            return answer({ ok: true, removed })
          }
          if (path.endsWith('/scope'))
            everyRequest = (body as { everyRequest: boolean }).everyRequest
          return answer({})
        }
        return answer({ key: { configured: true, publicKey: 'AQID' }, everyRequest })
      }),
    )
  })
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it('shows nothing when the server has no push keys', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer({ key: { configured: false }, everyRequest: false })),
    )
    const { container } = render(<BoardNotifications role="requester" />)
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(container.textContent).toBe('')
  })

  it("subscribes this device as the person's own, on the board's routes", async () => {
    render(<BoardNotifications role="requester" />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.push.turnOn }))
    await screen.findByRole('button', { name: en.requests.push.turnOff })
    expect(posted.map((p) => p.path)).toContain('/api/requests/push/subscribe')
    expect(posted.some((p) => p.path.startsWith('/api/panel/'))).toBe(false)
    expect(screen.queryByText(en.requests.push.everyRequest)).toBeNull()
  })

  it("drops another requester's subscription as soon as this one's board reads it, with nothing clicked", async () => {
    // Alice signed out and Bob signed in on the same browser: Bob never turns notifications on.
    current = other
    render(<BoardNotifications role="requester" />)
    expect(await screen.findByRole('button', { name: en.requests.push.turnOn })).toBeTruthy()
    await waitFor(() => expect(other.unsubscribe).toHaveBeenCalledTimes(1))
    expect(current).toBeNull()
    expect(posted.some((p) => !p.path.endsWith('/status'))).toBe(false)
  })

  it("keeps this person's own subscription when the board reads it", async () => {
    current = subscription
    theirs = true
    render(<BoardNotifications role="requester" />)
    await screen.findByRole('button', { name: en.requests.push.turnOff })
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  })

  it("counts another sign-in's subscription on this browser as off, and replaces it with one of the person's own", async () => {
    current = other
    render(<BoardNotifications role="requester" />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.push.turnOn }))
    await screen.findByRole('button', { name: en.requests.push.turnOff })
    expect(other.unsubscribe).toHaveBeenCalledTimes(1)
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(posted).toContainEqual({
      path: '/api/requests/push/subscribe',
      body: subscription.toJSON(),
    })
    expect(
      posted.some(
        (p) => p.path.endsWith('/subscribe') && JSON.stringify(p.body).includes(other.endpoint),
      ),
    ).toBe(false)
  })

  it('leaves a subscription another sign-in made while the removal was answered', async () => {
    current = subscription
    theirs = true
    render(<BoardNotifications role="requester" />)
    const off = await screen.findByRole('button', { name: en.requests.push.turnOff })
    duringRemoval = () => {
      current = other
      otherSignedIn = true
    }
    fireEvent.click(off)
    await screen.findByRole('button', { name: en.requests.push.turnOff })
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(other.unsubscribe).not.toHaveBeenCalled()
  })

  it("turns this person's device off", async () => {
    current = subscription
    theirs = true
    render(<BoardNotifications role="requester" />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.push.turnOff }))
    await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledTimes(1))
    expect(posted).toContainEqual({
      path: '/api/requests/push/unsubscribe',
      body: { endpoint: subscription.endpoint },
    })
  })

  it('drops on its next read a subscription the server no longer holds of this person', async () => {
    current = subscription
    theirs = true
    render(<BoardNotifications role="requester" />)
    const off = await screen.findByRole('button', { name: en.requests.push.turnOff })
    theirs = false
    fireEvent.click(off)
    await screen.findByRole('button', { name: en.requests.push.turnOn })
    expect(posted).toContainEqual({
      path: '/api/requests/push/unsubscribe',
      body: { endpoint: subscription.endpoint },
    })
    // Not removed by the turn-off, which the server refused, but by the read after it: not this sign-in's.
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('leaves a subscription another sign-in made while the person was asked for the permission', async () => {
    vi.stubGlobal('Notification', {
      permission: 'default',
      requestPermission: vi.fn(async () => {
        current = other
        otherSignedIn = true
        return 'granted'
      }),
    })
    render(<BoardNotifications role="requester" />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.push.turnOn }))
    await waitFor(() => expect(posted.filter((p) => p.path.endsWith('/status'))).toHaveLength(1))
    await screen.findByRole('button', { name: en.requests.push.turnOff })
    expect(other.unsubscribe).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
    expect(posted.some((p) => p.path.endsWith('/subscribe'))).toBe(false)
  })

  it('sends nor drops a subscription the browser got after the control read it', async () => {
    current = subscription
    theirs = true
    render(<BoardNotifications role="requester" />)
    const off = await screen.findByRole('button', { name: en.requests.push.turnOff })
    current = other
    otherSignedIn = true
    theirs = false
    fireEvent.click(off)
    await screen.findByRole('button', { name: en.requests.push.turnOff })
    expect(posted.some((p) => p.path.endsWith('/unsubscribe'))).toBe(false)
    expect(other.unsubscribe).not.toHaveBeenCalled()
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  })

  it('asks again about a subscription another tab made while the server was asked, and never drops it', async () => {
    current = subscription
    // Another tab, signed in as someone else, replaced the subscription before the answer about the old one came.
    duringStatus = () => {
      if (current === subscription) current = other
    }
    render(<BoardNotifications role="requester" />)
    const on = await screen.findByRole('button', { name: en.requests.push.turnOn })
    // The new one was asked about in turn, and dropped for not being this sign-in's, on its own answer.
    expect(posted.filter((p) => p.path.endsWith('/status')).map((p) => p.body)).toEqual([
      subscription.toJSON(),
      other.toJSON(),
    ])
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(other.unsubscribe).toHaveBeenCalledTimes(1)
    duringStatus = () => {}
    // A tab of this sign-in subscribes before Turn on: the click leaves that one as it is.
    current = other
    otherSignedIn = true
    other.unsubscribe.mockClear()
    fireEvent.click(on)
    await screen.findByRole('button', { name: en.requests.push.turnOff })
    expect(other.unsubscribe).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('lets a PM choose every request, and back', async () => {
    render(<BoardNotifications role="pm" />)
    const box = (await screen.findByLabelText(en.requests.push.everyRequest)) as HTMLInputElement
    expect(box.checked).toBe(false)
    fireEvent.click(box)
    await waitFor(() =>
      expect(posted).toContainEqual({
        path: '/api/requests/push/scope',
        body: { everyRequest: true },
      }),
    )
    await waitFor(() =>
      expect(
        (screen.getByLabelText(en.requests.push.everyRequest) as HTMLInputElement).checked,
      ).toBe(true),
    )
  })
})

describe('keepOnlyOwnSubscription (#1196)', () => {
  const sub = (endpoint: string) => ({
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn(async () => true),
  })
  let current: ReturnType<typeof sub> | null
  let held: string[]
  let asked: { path: string; endpoint: string }[]
  /** Runs while the server is asked, before it answers: another tab may change the subscription meanwhile. */
  let duringStatus: () => void
  const keep = (path: string, signal = new AbortController().signal) =>
    keepOnlyOwnSubscription(path, signal)

  beforeEach(() => {
    current = null
    held = []
    asked = []
    duringStatus = () => {}
    vi.stubGlobal('Notification', { permission: 'granted' })
    vi.stubGlobal('PushManager', class {})
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { ready: Promise.resolve({ pushManager: { getSubscription: async () => current } }) },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        const { endpoint } = JSON.parse(String(init?.body)) as { endpoint: string }
        asked.push({ path, endpoint })
        duringStatus()
        return answer({ subscribed: held.includes(endpoint) })
      }),
    )
  })
  afterEach(() => {
    vi.useRealTimers()
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it("drops the owner's subscription once a person signed in on the browser", async () => {
    const owners = sub('https://push.example/owner')
    current = owners
    await keep('/api/requests/push/status')
    expect(asked).toEqual([{ path: '/api/requests/push/status', endpoint: owners.endpoint }])
    expect(owners.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("drops one requester's subscription once another requester signed in", async () => {
    const alices = sub('https://push.example/alice')
    current = alices
    held = ['https://push.example/bob']
    await keep('/api/requests/push/status')
    expect(alices.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("keeps the signed-in one's own subscription, and asks nothing of a browser with none", async () => {
    const own = sub('https://push.example/own')
    current = own
    held = [own.endpoint]
    await keep('/api/panel/push/status')
    expect(own.unsubscribe).not.toHaveBeenCalled()
    current = null
    asked = []
    await keep('/api/panel/push/status')
    expect(asked).toEqual([])
  })

  it('presents the keys with the endpoint, so the server can tell the browser holds the subscription', async () => {
    current = sub('https://push.example/before')
    const bodies: unknown[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_path: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return answer({ subscribed: false })
      }),
    )
    await keep('/api/requests/push/status')
    expect(bodies).toEqual([
      { endpoint: 'https://push.example/before', keys: { p256dh: 'p', auth: 'a' } },
    ])
  })

  it.each([
    ['a failure', 500],
    ['a refusal of a route of another role', 403],
  ])('keeps the subscription through %s, and asks again until answered', async (_name, status) => {
    vi.useFakeTimers()
    const own = sub('https://push.example/own')
    current = own
    held = [own.endpoint]
    let refusals = 2
    const reply = vi.fn(async (_path: string, init?: RequestInit) => {
      const { endpoint } = JSON.parse(String(init?.body)) as { endpoint: string }
      if (refusals-- > 0) return new Response('{}', { status })
      return answer({ subscribed: held.includes(endpoint) })
    })
    vi.stubGlobal('fetch', reply)
    const done = keep('/api/panel/push/status')
    await vi.advanceTimersByTimeAsync(0)
    expect(own.unsubscribe).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(RETRY_MS * 2)
    await done
    expect(reply).toHaveBeenCalledTimes(3)
    expect(own.unsubscribe).not.toHaveBeenCalled()
    expect(current).toBe(own)
  })

  it("tries again until the browser drops a subscription that is not this sign-in's", async () => {
    vi.useFakeTimers()
    const before = sub('https://push.example/before')
    before.unsubscribe.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(false)
    current = before
    const done = keep('/api/requests/push/status')
    await vi.advanceTimersByTimeAsync(0)
    expect(before.unsubscribe).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(RETRY_MS)
    expect(before.unsubscribe).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(RETRY_MS)
    await done
    expect(before.unsubscribe).toHaveBeenCalledTimes(3)
    expect(asked).toHaveLength(3)
  })

  it('stops trying once the page is left', async () => {
    vi.useFakeTimers()
    const before = sub('https://push.example/before')
    before.unsubscribe.mockResolvedValue(false)
    current = before
    const stop = new AbortController()
    const done = keep('/api/requests/push/status', stop.signal)
    await vi.advanceTimersByTimeAsync(0)
    stop.abort()
    await done
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3)
    expect(before.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('asks about a subscription another tab made while the server was asked, and never drops it on the old answer', async () => {
    const before = sub('https://push.example/before')
    const mine = sub('https://push.example/mine')
    current = before
    held = [mine.endpoint]
    // Another tab of this sign-in replaced the subscription before the answer about the old one came.
    duringStatus = () => {
      if (current === before) current = mine
    }
    await keep('/api/requests/push/status')
    expect(asked.map((a) => a.endpoint)).toEqual([before.endpoint, mine.endpoint])
    expect(before.unsubscribe).not.toHaveBeenCalled()
    expect(mine.unsubscribe).not.toHaveBeenCalled()
  })
})
