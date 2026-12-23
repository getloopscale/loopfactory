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
        if (path.endsWith('/status')) return answer({ subscribed: true, id: 7, allRequests: false })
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

  it.each(['owner', 'pm'] as const)(
    'keeps notifications for the binding returned by %s opt-in',
    async (account) => {
      browser('granted')
      const registration = await navigator.serviceWorker.ready
      const currentMessage = { data: { binding: 7 }, close: vi.fn() }
      const previous = { data: { binding: 5 }, close: vi.fn() }
      Object.assign(registration, { getNotifications: async () => [currentMessage, previous] })
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) => {
          if (path.endsWith('/subscribe')) return answer({ configured: true, id: 7 })
          if (path.endsWith('/status'))
            return answer({ subscribed: true, id: 7, allRequests: false })
          return answer({ configured: true, publicKey: 'AQID', devices: [] })
        }),
      )
      render(<PushNotifications role={account === 'owner' ? undefined : 'pm'} />)
      fireEvent.click(await screen.findByText(en.setup.push.turnOn))
      await waitFor(() => expect(previous.close).toHaveBeenCalled())
      expect(currentMessage.close).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['pm', 'scope', 'key'],
    ['pm', 'scope', 'status'],
    ['owner', 'enable', 'status'],
    ['requester', 'enable', 'key'],
    ['owner', 'disable', 'key'],
    ['requester', 'disable', 'status'],
    ['owner', 'remove', 'key'],
  ] as const)(
    'revokes old %s notifications on %s even if %s fails',
    async (account, action, failure) => {
      browser('granted')
      current = subscription
      const previous = { data: { binding: 7, requiresPm: account === 'pm' }, close: vi.fn() }
      const replacement = { data: { binding: 8 }, close: vi.fn() }
      const postMessage = vi.fn()
      Object.assign(await navigator.serviceWorker.ready, {
        active: { postMessage },
        getNotifications: async () => [previous, replacement],
      })
      const removing = action === 'disable' || action === 'remove'
      let saves = 0
      let down = true
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) => {
          if (path.endsWith('/subscribe') || path.endsWith('/unsubscribe')) {
            saves++
            return answer(removing ? { ok: true } : { configured: true, id: 8 })
          }
          if (saves && down && path.endsWith('/' + failure))
            return new Response('', { status: 503 })
          if (path.endsWith('/status')) {
            if (saves ? removing : action === 'enable') return answer({ subscribed: false })
            return answer({
              subscribed: true,
              id: saves ? 8 : 7,
              allRequests: !saves && account === 'pm',
            })
          }
          return answer({ configured: true, publicKey: 'AQID', devices: [device] })
        }),
      )
      render(<PushNotifications role={account === 'owner' ? undefined : account} />)
      const labels = {
        enable: en.setup.push.turnOn,
        disable: en.setup.push.turnOff,
        remove: en.setup.push.remove,
      }
      fireEvent.click(
        action === 'scope'
          ? await screen.findByLabelText(en.setup.push.allRequests)
          : await screen.findByText(labels[action]),
      )
      const retry = await screen.findByText(en.setup.push.retryStatus)
      expect(previous.close).toHaveBeenCalled()
      expect(postMessage).toHaveBeenCalledWith(
        removing
          ? { type: 'push-binding-removed', id: 7 }
          : { type: 'push-binding-saved', id: 8, allRequests: false },
      )
      expect(replacement.close).not.toHaveBeenCalled()
      previous.close.mockClear()
      down = false
      fireEvent.click(retry)
      await screen.findByText(removing ? en.setup.push.turnOn : en.setup.push.turnOff)
      if (!removing) expect(previous.close).toHaveBeenCalled()
      expect(replacement.close).not.toHaveBeenCalled()
      expect(saves).toBe(1)
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
    },
  )

  it('keeps a new PM notification when changing the scope', async () => {
    browser('granted')
    current = subscription
    const registration = await navigator.serviceWorker.ready
    const currentMessage = { data: { binding: 8, requiresPm: true }, close: vi.fn() }
    const previous = { data: { binding: 7 }, close: vi.fn() }
    Object.assign(registration, { getNotifications: async () => [currentMessage, previous] })
    let id = 7
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path.endsWith('/subscribe')) {
          id = 8
          return answer({ configured: true, id })
        }
        if (path.endsWith('/status')) return answer({ subscribed: true, id, allRequests: id === 8 })
        return answer({ configured: true, publicKey: 'AQID' })
      }),
    )
    render(<PushNotifications role="pm" />)
    await screen.findByText(en.setup.push.turnOff)
    fireEvent.click(screen.getByLabelText(en.setup.push.allRequests))
    await waitFor(() => expect(previous.close).toHaveBeenCalled())
    expect(currentMessage.close).not.toHaveBeenCalled()
  })

  it.each(['owner', 'pm'] as const)(
    'a late %s subscription response cannot dismiss a newer account’s notification',
    async (account) => {
      browser('granted')
      current = account === 'pm' ? subscription : null
      const registration = await navigator.serviceWorker.ready
      const newer = { data: { binding: 9 }, close: vi.fn() }
      Object.assign(registration, { getNotifications: async () => [newer] })
      let id = 7
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) => {
          if (path.endsWith('/subscribe')) {
            id = 9
            return answer({ configured: true, id: 8 })
          }
          if (path.endsWith('/status')) return answer({ subscribed: true, id, allRequests: false })
          return answer({ configured: true, publicKey: 'AQID', devices: [] })
        }),
      )
      render(<PushNotifications role={account === 'owner' ? undefined : account} />)
      fireEvent.click(
        account === 'owner'
          ? await screen.findByText(en.setup.push.turnOn)
          : await screen.findByLabelText(en.setup.push.allRequests),
      )
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: en.setup.push.turnOff }).hasAttribute('disabled'),
        ).toBe(false),
      )
      expect(id).toBe(9)
      expect(newer.close).not.toHaveBeenCalled()
    },
  )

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

  it.each([undefined, 'requester'] as const)(
    'disables delivery without revoking a browser that another account claimed during the response for %s',
    async (role) => {
      browser('granted')
      current = subscription
      let finish!: (response: Response) => void
      const pending = new Promise<Response>((resolve) => {
        finish = resolve
      })
      let binding = 7
      const removed = vi.fn(() => pending)
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) => {
          if (path.endsWith('/status'))
            return answer({ subscribed: true, id: binding, allRequests: false })
          if (path.endsWith('/unsubscribe')) return removed()
          return answer({ configured: true, publicKey: 'AQID', devices: [device] })
        }),
      )
      render(<PushNotifications role={role} />)
      fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOff }))
      await waitFor(() => expect(removed).toHaveBeenCalled())
      binding = 8
      finish(answer({ ok: true }))
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: en.setup.push.turnOff }).hasAttribute('disabled'),
        ).toBe(false),
      )
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
    },
  )

  it.each(['owner', 'requester'] as const)(
    'turns off the %s device on the server and leaves the browser subscription available for reuse',
    async (account) => {
      const role = account === 'owner' ? undefined : account
      browser('granted')
      current = subscription
      let active = true
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string, init?: RequestInit) => {
          if (path.endsWith('/status'))
            return answer(
              active ? { subscribed: true, id: 7, allRequests: false } : { subscribed: false },
            )
          if (path.endsWith('/unsubscribe')) {
            posted.push({ path, body: JSON.parse(String(init?.body)) })
            active = false
            return answer({ ok: true })
          }
          return answer({ configured: true, publicKey: 'AQID', devices: [device] })
        }),
      )
      render(<PushNotifications role={role} />)
      fireEvent.click(await screen.findByRole('button', { name: en.setup.push.turnOff }))
      await screen.findByRole('button', { name: en.setup.push.turnOn })
      expect(posted).toEqual([
        {
          path: role ? '/api/requests/push/unsubscribe' : '/api/panel/push/unsubscribe',
          body: { id: 7 },
        },
      ])
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
    },
  )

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
    expect(screen.getByRole('button', { name: en.setup.push.retryStatus })).toBeTruthy()
  })

  it('lets the PM opt in to all requests on this device', async () => {
    browser('granted')
    render(<PushNotifications role="pm" />)
    fireEvent.click(await screen.findByLabelText(en.setup.push.allRequests))
    fireEvent.click(screen.getByText(en.setup.push.turnOn))
    await screen.findByText(en.setup.push.turnOff)
    expect(posted).toEqual([
      {
        path: '/api/requests/push/subscribe',
        body: { ...subscription.toJSON(), allRequests: true },
      },
    ])
    expect(screen.queryByText(en.setup.push.sendTest)).toBeNull()
  })

  it('requires explicit opt-in for a reused browser and offers no wider scope to a requester', async () => {
    browser('granted')
    current = subscription
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) =>
        path.endsWith('/status')
          ? answer({ subscribed: false })
          : answer({ configured: true, publicKey: 'AQID' }),
      ),
    )
    render(<PushNotifications role="requester" />)
    await screen.findByText(en.setup.push.turnOn)
    expect(screen.queryByText(en.setup.push.allRequests)).toBeNull()
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  })

  it.each([undefined, 'requester'] as const)(
    'keeps a subscription through a failed status check for %s',
    async (role) => {
      browser('granted')
      current = subscription
      let down = true
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) => {
          if (path.endsWith('/status'))
            return down
              ? new Response('', { status: 503 })
              : answer({ subscribed: true, id: 7, allRequests: false })
          return answer({ configured: true, publicKey: 'AQID', devices: [device] })
        }),
      )
      render(<PushNotifications role={role} />)
      const retry = await screen.findByText(en.setup.push.retryStatus)
      down = false
      fireEvent.click(retry)
      await screen.findByText(en.setup.push.turnOff)
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
      expect(subscribe).not.toHaveBeenCalled()
    },
  )
})
