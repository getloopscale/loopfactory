import { Badge, Button } from '@getloopscale/ui'
import { useCallback, useEffect, useState } from 'react'

import type { BoardPush, PushDevices, PushKey } from '../../shared/push'
import { get, post } from '../lib/api'
import { useCopy } from '../lib/copy'

type State = 'loading' | 'unsupported' | 'not_configured' | 'denied' | 'off' | 'on'

const supported = () =>
  typeof navigator !== 'undefined' &&
  'serviceWorker' in navigator &&
  typeof window !== 'undefined' &&
  'PushManager' in window &&
  'Notification' in window

/** The VAPID key as the bytes `subscribe` wants. */
function keyBytes(key: string): Uint8Array {
  const padded = (key + '='.repeat((4 - (key.length % 4)) % 4))
    .replace(/-/g, '+')
    .replace(/_/g, '/')
  const raw = atob(padded)
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

const registration = () => navigator.serviceWorker.ready

/**
 * Whether the server holds this browser's subscription as the signed-in one's device. One browser has one
 * subscription, held by the sign-in that made it (#1196): having one is not having it for oneself.
 */
async function ownsThisBrowser(statusPath: string): Promise<boolean> {
  const existing = await (await registration()).pushManager.getSubscription()
  if (!existing) return false
  return (await post<{ subscribed: boolean }>(statusPath, { endpoint: existing.endpoint }))
    .subscribed
}

/**
 * A subscription of the signed-in one's own. One this browser already has belongs to another sign-in (the server
 * says it is not this one's), so it is dropped first, with its keys: a push still queued for that one can no longer
 * reach the browser, and its row goes with the push service's 404 or 410. An endpoint never changes hands (#1196).
 */
async function freshSubscription(publicKey: string): Promise<PushSubscription> {
  const manager = (await registration()).pushManager
  await (await manager.getSubscription())?.unsubscribe()
  return manager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(publicKey) as BufferSource,
  })
}

/**
 * Removes this browser's subscription on the server, and in the browser only when the server removed it as the
 * signed-in one's and the browser still has that same subscription: one made meanwhile (another endpoint, since an
 * endpoint never changes hands) is left alone.
 */
async function releaseThisBrowser(unsubscribePath: string): Promise<void> {
  const sub = await (await registration()).pushManager.getSubscription()
  if (!sub) return
  const answer = await post<{ removed?: boolean }>(unsubscribePath, { endpoint: sub.endpoint })
  if (!answer.removed) return
  const now = await (await registration()).pushManager.getSubscription()
  // The object read before the call: unsubscribing it never touches a subscription made after it.
  if (now?.endpoint === sub.endpoint) await sub.unsubscribe()
}

export function PushNotifications() {
  const { t } = useCopy()
  const c = t.setup.push
  const [state, setState] = useState<State>('loading')
  const [key, setKey] = useState<PushKey>()
  const [devices, setDevices] = useState<PushDevices['devices']>([])
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const k = await get<PushKey>('/api/panel/push/key')
      setKey(k)
      const list = await get<PushDevices>('/api/panel/push')
      setDevices(list.devices)
      if (!k.configured) return setState('not_configured')
      if (!supported()) return setState('unsupported')
      if (Notification.permission === 'denied') return setState('denied')
      setState((await ownsThisBrowser('/api/panel/push/status')) ? 'on' : 'off')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
      setState(supported() ? 'off' : 'unsupported')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function run(work: () => Promise<void>) {
    setBusy(true)
    setMessage(undefined)
    try {
      await work()
      await load()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const turnOn = () =>
    run(async () => {
      if (!key?.configured) return
      if ((await Notification.requestPermission()) !== 'granted') return
      await post('/api/panel/push/subscribe', (await freshSubscription(key.publicKey)).toJSON())
    })

  const turnOff = () => run(() => releaseThisBrowser('/api/panel/push/unsubscribe'))

  const test = () =>
    run(async () => {
      const result = await post<{ sent: number }>('/api/panel/push/test')
      setMessage(c.testResult(result.sent))
    })

  const remove = (id: number) =>
    run(async () => {
      await post('/api/panel/push/unsubscribe', { id })
    })

  if (state === 'loading') return null
  const tone = state === 'on' ? 'success' : state === 'not_configured' ? 'warning' : 'outline'
  const status = state === 'on' ? c.on : state === 'not_configured' ? c.notConfigured : c.off
  return (
    <section
      aria-label={c.label}
      className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm"
    >
      <div className="flex flex-wrap items-center gap-3">
        <Badge variant={tone} className="whitespace-nowrap">
          {status}
        </Badge>
        <span className="font-medium">{c.label}</span>
        {state === 'off' ? (
          <Button size="sm" className="ml-auto" disabled={busy} onClick={turnOn}>
            {c.turnOn}
          </Button>
        ) : null}
        {state === 'on' ? (
          <span className="ml-auto flex gap-2">
            <Button size="sm" variant="secondary" disabled={busy} onClick={test}>
              {c.sendTest}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={turnOff}>
              {c.turnOff}
            </Button>
          </span>
        ) : null}
      </div>
      {state === 'unsupported' ? <p className="text-muted-foreground">{c.unsupported}</p> : null}
      {state === 'not_configured' ? (
        <p className="text-muted-foreground">{c.notConfiguredHelp}</p>
      ) : null}
      {state === 'denied' ? <p className="text-muted-foreground">{c.denied}</p> : null}
      {message ? <p role="status">{message}</p> : null}
      {state !== 'not_configured' ? (
        <div>
          <h3 className="font-medium">{c.devices}</h3>
          {devices.length === 0 ? (
            <p className="text-muted-foreground">{c.noDevices}</p>
          ) : (
            <ul className="space-y-1">
              {devices.map((d) => (
                <li key={d.id} className="flex items-center gap-3">
                  <span>{d.label}</span>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="ml-auto"
                    disabled={busy}
                    onClick={() => remove(d.id)}
                  >
                    {c.remove}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  )
}

type BoardState = 'loading' | 'hidden' | 'unsupported' | 'denied' | 'off' | 'on'

/**
 * Web Push on this device for a person on the list, on the business board (#1196): a push when one of their requests
 * needs their answer or is live, and for a PM the choice of every request. This browser counts as on only when the
 * server holds its subscription as this person's: a browser shared with another sign-in is not.
 */
export function BoardNotifications({ role }: { role: 'requester' | 'pm' }) {
  const { t } = useCopy()
  const c = t.requests.push
  const [state, setState] = useState<BoardState>('loading')
  const [push, setPush] = useState<BoardPush>()
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const answer = await get<BoardPush>('/api/requests/push')
      setPush(answer)
      // A person cannot configure the server: with no keys there is nothing to offer.
      if (!answer?.key?.configured) return setState('hidden')
      if (!supported()) return setState('unsupported')
      if (Notification.permission === 'denied') return setState('denied')
      setState((await ownsThisBrowser('/api/requests/push/status')) ? 'on' : 'off')
    } catch {
      setState('hidden')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function run(work: () => Promise<void>) {
    setBusy(true)
    setMessage(undefined)
    try {
      await work()
      await load()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const turnOn = () =>
    run(async () => {
      if (!push?.key.configured) return
      if ((await Notification.requestPermission()) !== 'granted') return
      const sub = await freshSubscription(push.key.publicKey)
      await post('/api/requests/push/subscribe', sub.toJSON())
    })

  const turnOff = () => run(() => releaseThisBrowser('/api/requests/push/unsubscribe'))

  const choose = (everyRequest: boolean) =>
    run(async () => {
      await post('/api/requests/push/scope', { everyRequest })
    })

  if (state === 'loading' || state === 'hidden') return null
  return (
    <section aria-label={c.label} className="flex flex-wrap items-center gap-3 text-sm">
      <Badge variant={state === 'on' ? 'success' : 'outline'} className="whitespace-nowrap">
        {state === 'on' ? c.on : c.off}
      </Badge>
      <span className="font-medium">{c.label}</span>
      {state === 'off' ? (
        <Button size="sm" variant="secondary" disabled={busy} onClick={turnOn}>
          {c.turnOn}
        </Button>
      ) : null}
      {state === 'on' ? (
        <Button size="sm" variant="secondary" disabled={busy} onClick={turnOff}>
          {c.turnOff}
        </Button>
      ) : null}
      {role === 'pm' ? (
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={push?.everyRequest ?? false}
            disabled={busy}
            onChange={(event) => choose(event.target.checked)}
          />
          {c.everyRequest}
        </label>
      ) : null}
      {state === 'on' || state === 'off' ? (
        <span className="text-muted-foreground">{c.help}</span>
      ) : null}
      {state === 'unsupported' ? (
        <span className="text-muted-foreground">{c.unsupported}</span>
      ) : null}
      {state === 'denied' ? <span className="text-muted-foreground">{c.denied}</span> : null}
      {message ? <p role="status">{message}</p> : null}
    </section>
  )
}
