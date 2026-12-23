// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: async (_: string, run: () => Promise<void>) => run() },
    })
    vi.stubGlobal('caches', { open: vi.fn() })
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
        if (init?.method === 'POST') {
          if (path === '/api/requests' && JSON.parse(String(init.body)).push === 'status')
            return answer({
              configured: true,
              publicKey: 'AQID',
              subscribed: !!current,
              allRequests: false,
            })
          posted.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined })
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
    Reflect.deleteProperty(navigator, 'locks')
  })

  it.each([undefined, 'requester', 'pm'] as const)(
    'does not offer push to %s without Web Locks',
    async (role) => {
      browser('granted')
      Reflect.deleteProperty(navigator, 'locks')
      render(<PushNotifications role={role} />)
      await screen.findByText(en.setup.push.label)
      expect(screen.queryByText(en.setup.push.turnOn)).toBeNull()
      expect(screen.getByText(en.setup.push.unsupported)).toBeTruthy()
      expect(subscribe).not.toHaveBeenCalled()
    },
  )

  it('does not offer push without receipt storage', async () => {
    browser('granted')
    vi.stubGlobal('caches', undefined)
    render(<PushNotifications role="requester" />)
    await screen.findByText(en.setup.push.label)
    expect(screen.queryByText(en.setup.push.turnOn)).toBeNull()
    expect(screen.getByText(en.setup.push.unsupported)).toBeTruthy()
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

  it.each(['requester', 'pm'] as const)(
    'lets a %s opt in on an endpoint registered to another account',
    async (role) => {
      browser('granted')
      current = subscription
      const calls: unknown[] = []
      let subscribed = false
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string, init: RequestInit) => {
          expect(path).toBe('/api/requests')
          const body = JSON.parse(String(init.body))
          if (body.push === 'status')
            return answer({
              configured: true,
              publicKey: 'AQID',
              subscribed,
              allRequests: role === 'pm' && subscribed,
            })
          calls.push(body)
          subscribed = body.push === 'subscribe'
          return answer({ ok: true })
        }),
      )
      render(<PushNotifications role={role} />)
      const on = await screen.findByRole('button', { name: en.setup.push.turnOn })
      if (role === 'pm') fireEvent.click(screen.getByLabelText(en.setup.push.allRequests))
      else expect(screen.queryByRole('checkbox')).toBeNull()
      fireEvent.click(on)
      fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOff }))
      await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce())
      expect(calls).toEqual([
        { push: 'subscribe', device: subscription.toJSON(), allRequests: role === 'pm' },
        { push: 'unsubscribe', device: subscription.toJSON() },
      ])
    },
  )

  it.each([undefined, 'requester'] as const)(
    'preserves the device on a transient status failure for %s',
    async (role) => {
      browser('granted')
      current = subscription
      let down = true
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) => {
          if (path !== '/api/requests')
            return answer({ configured: true, publicKey: 'AQID', devices: [] })
          if (down) return new Response(null, { status: 503 })
          return answer({
            configured: true,
            publicKey: 'AQID',
            subscribed: true,
            allRequests: false,
          })
        }),
      )
      render(<PushNotifications role={role} />)
      const retry = await screen.findByRole('button', { name: 'Retry notification status' })
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      expect(screen.queryByText(en.setup.push.turnOn)).toBeNull()
      down = false
      fireEvent.click(retry)
      await screen.findByRole('button', { name: en.setup.push.turnOff })
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
      expect(subscribe).not.toHaveBeenCalled()
    },
  )

  it('does not unsubscribe a browser after another account took the device', async () => {
    browser('granted')
    current = subscription
    render(<PushNotifications />)
    const off = await screen.findByRole('button', { name: en.setup.push.turnOff })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 409 })),
    )
    fireEvent.click(off)
    await screen.findByRole('status')
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  })
})
