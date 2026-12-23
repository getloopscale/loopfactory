// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { refreshPushIdentity } from '../lib/push-identity'
import { en } from '../lib/copy/en'

import { PushNotifications } from './PushNotifications'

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
    unsubscribe: vi.fn(async () => true),
  }
  let current: typeof subscription | null
  let posted: { path: string; body: unknown }[]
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
    subscribe.mockClear()
    subscription.unsubscribe.mockClear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path.endsWith('/status')) return answer({ id: 7, allRequests: false })
        if (init?.method === 'POST') {
          posted.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined })
          return answer(path.endsWith('/test') ? { sent: 1 } : { ok: true })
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
    expect(posted).toEqual([{ path: '/api/panel/push/subscribe', body: subscription.toJSON() }])
  })

  it('subscribes nothing when the owner refuses the permission', async () => {
    browser('default', 'denied')
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOn }))
    await waitFor(() => expect(Notification.requestPermission).toHaveBeenCalled())
    await screen.findByRole('button', { name: en.setup.push.turnOn })
    expect(subscribe).not.toHaveBeenCalled()
    expect(posted).toEqual([])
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
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.sendTest }))
    await waitFor(() => expect(posted.map((p) => p.path)).toEqual(['/api/panel/push/test']))
    expect((await screen.findByRole('status')).textContent).toBe(en.setup.push.testResult(1))
  })

  it('turns a subscribed device off on the server and in the browser', async () => {
    browser('granted')
    current = subscription
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOff }))
    await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledTimes(1))
    expect(posted).toEqual([
      { path: '/api/panel/push/unsubscribe', body: { endpoint: subscription.endpoint } },
    ])
  })

  it('removes a device of the list by its id', async () => {
    browser('granted')
    render(<PushNotifications />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.remove }))
    await waitFor(() =>
      expect(posted).toEqual([{ path: '/api/panel/push/unsubscribe', body: { id: 7 } }]),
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
    expect(screen.getByRole('button', { name: en.setup.push.retry })).toBeTruthy()
  })

  it('requires a matching registration before showing on, and lets a PM explicitly opt into all requests', async () => {
    browser('granted')
    current = subscription
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/key')) return answer({ configured: true, publicKey: 'AQID' })
      if (path.endsWith('/status'))
        return answer(posted.length ? { id: 8, allRequests: true } : { id: null })
      posted.push({ path, body: JSON.parse(String(init?.body)) })
      return answer({ ok: true })
    })
    vi.stubGlobal('fetch', fetch)
    render(<PushNotifications board="pm" />)
    const toggle = await screen.findByRole('checkbox')
    expect((toggle as HTMLInputElement).checked).toBe(false)
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: en.setup.push.turnOn }))
    await screen.findByRole('button', { name: en.setup.push.turnOff })
    expect(posted).toEqual([
      {
        path: '/api/requests/push/subscribe',
        body: { ...subscription.toJSON(), allRequests: true },
      },
    ])
    expect(screen.queryByText(en.setup.push.sendTest)).toBeNull()
    expect(screen.queryByText(en.setup.push.devices)).toBeNull()
  })

  it.each([undefined, 'requester'] as const)(
    'keeps a valid %s device through a failed status check and retry',
    async (board) => {
      browser('granted')
      current = subscription
      let fail = true
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) => {
          if (path.endsWith('/status'))
            return fail
              ? new Response(null, { status: 503 })
              : answer({ id: 7, allRequests: false })
          return answer({ configured: true, publicKey: 'AQID', devices: [] })
        }),
      )
      render(<PushNotifications board={board} />)
      const retry = await screen.findByRole('button', { name: en.setup.push.retry })
      fail = false
      fireEvent.click(retry)
      await screen.findByRole('button', { name: en.setup.push.turnOff })
      expect(screen.queryByRole('checkbox')).toBeNull()
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
      expect(subscribe).not.toHaveBeenCalled()
    },
  )
  it.each(['requester', 'pm', undefined] as const)(
    'rechecks mounted %s controls across tabs and ignores a superseded status',
    async (board) => {
      browser('granted')
      current = subscription
      const channels = new Set<Channel>()
      class Channel {
        onmessage: (() => void) | null = null
        constructor() {
          channels.add(this)
        }
        postMessage() {
          for (const other of channels) if (other !== this) other.onmessage?.()
        }
        close() {
          channels.delete(this)
        }
      }
      vi.stubGlobal('BroadcastChannel', Channel)

      let resolveOld!: (response: Response) => void
      const pending = new Promise<Response>((resolve) => {
        resolveOld = resolve
      })
      const status = vi
        .fn()
        .mockResolvedValueOnce(answer({ id: 7, allRequests: board === 'pm' }))
        .mockReturnValueOnce(pending)
        .mockResolvedValueOnce(answer({ id: null }))
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) =>
          path.endsWith('/status')
            ? status()
            : answer({ configured: true, publicKey: 'AQID', devices: [device] }),
        ),
      )
      render(<PushNotifications board={board} />)
      await screen.findByRole('button', { name: en.setup.push.turnOff })
      await act(async () => refreshPushIdentity(false))
      expect(screen.queryByRole('button', { name: en.setup.push.turnOff })).toBeNull()
      await waitFor(() => expect(status).toHaveBeenCalledTimes(2))
      await act(async () => refreshPushIdentity(true))
      await screen.findByRole('button', { name: en.setup.push.turnOn })
      await act(async () => resolveOld(answer({ id: 7, allRequests: true })))
      expect(screen.queryByRole('button', { name: en.setup.push.turnOff })).toBeNull()
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
    },
  )

  it('rechecks a restored tab even when cross-tab messaging is unavailable', async () => {
    browser('granted')
    current = subscription
    vi.stubGlobal('BroadcastChannel', undefined)
    render(<PushNotifications board="requester" />)
    await screen.findByRole('button', { name: en.setup.push.turnOff })
    current = null
    fireEvent(window, new Event('pageshow'))
    await screen.findByRole('button', { name: en.setup.push.turnOn })
  })

  it('does not register the next account when permission resolves after a session change', async () => {
    browser('default')
    let grant!: (value: string) => void
    vi.stubGlobal('Notification', {
      permission: 'default',
      requestPermission: () =>
        new Promise((resolve) => {
          grant = resolve
        }),
    })
    render(<PushNotifications board="requester" />)
    fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOn }))
    fireEvent(window, new Event('pageshow'))
    await act(async () => grant('granted'))
    expect(subscribe).not.toHaveBeenCalled()
    expect(posted).toEqual([])
  })

  it('does not unsubscribe a browser reassigned while the server was removing its previous registration', async () => {
    browser('granted')
    current = subscription
    let removed!: (value: Response) => void
    const pending = new Promise<Response>((resolve) => {
      removed = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path.endsWith('/status')) return answer({ id: 7, allRequests: false })
        if (path.endsWith('/unsubscribe')) return pending
        return answer({ configured: true, publicKey: 'AQID' })
      }),
    )
    render(<PushNotifications board="requester" />)
    const off = await screen.findByRole('button', { name: en.setup.push.turnOff })
    await act(async () => {
      fireEvent.click(off)
    })
    fireEvent(window, new Event('pageshow'))
    await act(async () => removed(answer({ ok: true })))
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  })

  it('rechecks a visible tab after returning from the background without a focus event', async () => {
    browser('granted')
    current = subscription
    vi.stubGlobal('BroadcastChannel', undefined)
    render(<PushNotifications board="requester" />)
    await screen.findByRole('button', { name: en.setup.push.turnOff })
    current = null
    fireEvent(document, new Event('visibilitychange'))
    await screen.findByRole('button', { name: en.setup.push.turnOn })
  })
})
