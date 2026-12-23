import { Badge, Button } from '@getloopscale/ui'
import { useCallback, useEffect, useRef, useState } from 'react'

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

/** The endpoint of this browser's subscription now, or null when it has none. */
const browserEndpoint = async () =>
  (await (await registration()).pushManager.getSubscription())?.endpoint ?? null

/** How long a browser waits before it tries again to verify or drop a subscription it could not (#1196). */
export const RETRY_MS = 30_000

/** The tries a read gets when the subscription changes while the server is asked about it. */
const READS = 3

/**
 * This browser's subscription as the server holds it for the signed-in one: `endpoint` is set only for one the server
 * said is theirs (`owned`), and is null otherwise. One browser has one subscription, held by the sign-in that made it
 * (#1196): having one is not having it for oneself. The browser presents its endpoint and keys, so the server stops
 * sending to one another sign-in holds (`verifyDevice`); one the server answered is not theirs is dropped too, with
 * its keys, so the browser shows nothing more of whoever signed in before, whether or not this one turns
 * notifications on. A question the server did not answer (a failure, a refusal) proves nothing: the subscription is
 * kept and the read throws, so the caller tries again. An answer is only ever applied to the subscription it was
 * about: when the browser's subscription changed while the server was asked, the new one is asked about in turn. It
 * also throws when the subscription kept changing, or the browser would not drop it.
 */
async function readThisBrowser(
  statusPath: string,
  tries = READS,
): Promise<{ endpoint: string | null; owned: boolean }> {
  const sub = await (await registration()).pushManager.getSubscription()
  if (!sub) return { endpoint: null, owned: false }
  const { subscribed } = await post<{ subscribed: boolean }>(statusPath, sub.toJSON())
  if ((await browserEndpoint()) !== sub.endpoint) {
    if (tries > 1) return readThisBrowser(statusPath, tries - 1)
    throw new Error(CHANGING)
  }
  if (subscribed === true) return { endpoint: sub.endpoint, owned: true }
  if (subscribed !== false) throw new Error(UNANSWERED)
  // The object read before the call, still the browser's: unsubscribing it never touches one made after it.
  if (!(await sub.unsubscribe().catch(() => false))) throw new Error(NOT_DROPPED)
  return { endpoint: null, owned: false }
}

const UNANSWERED = "the server did not say whose this browser's subscription is"
const CHANGING = "this browser's subscription kept changing while it was checked"
const NOT_DROPPED = "this browser would not drop a subscription that is not this sign-in's"

/**
 * Keeps this browser's subscription only when the server holds it as the signed-in one's device (`statusPath`, the
 * owner's or a person's status), trying again every `RETRY_MS` until it settled or `signal` aborts. The layout calls it
 * on every signed-in page, so a change of who is signed in stops the previous one's pushes once the server answers,
 * and a failure in between drops nothing (#1196). A browser with no Web Push has nothing to keep.
 */
export async function keepOnlyOwnSubscription(
  statusPath: string,
  signal: AbortSignal,
): Promise<void> {
  if (!supported()) return
  while (!signal.aborted) {
    try {
      await readThisBrowser(statusPath)
      return
    } catch {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, RETRY_MS)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true },
        )
      })
    }
  }
}

/**
 * A new subscription of the signed-in one's own, or null when the browser already has one: the control read none
 * (one that was not theirs was dropped when it was read, `readThisBrowser`), so one there now is another tab's, made
 * meanwhile, and is left as it is for the next read. An endpoint never changes hands (#1196).
 */
async function freshSubscription(publicKey: string): Promise<PushSubscription | null> {
  const manager = (await registration()).pushManager
  if (await manager.getSubscription()) return null
  return manager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(publicKey) as BufferSource,
  })
}

/**
 * Removes the subscription the control read (`seen`) on the server, and in the browser only when the server removed
 * it as the signed-in one's and the browser still has that same one. A subscription the browser got meanwhile (another
 * endpoint, since an endpoint never changes hands) is neither sent nor dropped.
 */
async function releaseThisBrowser(unsubscribePath: string, seen: string | null): Promise<void> {
  const sub = await (await registration()).pushManager.getSubscription()
  if (!sub || sub.endpoint !== seen) return
  const answer = await post<{ removed?: boolean }>(unsubscribePath, { endpoint: sub.endpoint })
  if (!answer.removed) return
  // The object read before the call: unsubscribing it never touches a subscription made after it.
  if ((await browserEndpoint()) === sub.endpoint) await sub.unsubscribe()
}

/**
 * Web Push on this device: turn it on or off, send a test, and see or remove the devices subscribed. The
 * browser holds the subscription; the server keeps its address and keys, and only the public key reaches here.
 */
export function PushNotifications() {
  const { t } = useCopy()
  const c = t.setup.push
  const [state, setState] = useState<State>('loading')
  const [key, setKey] = useState<PushKey>()
  const [devices, setDevices] = useState<PushDevices['devices']>([])
  /** The endpoint the control last read as this sign-in's own, or null. */
  const seen = useRef<string | null>(null)
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    seen.current = null
    try {
      const k = await get<PushKey>('/api/panel/push/key')
      setKey(k)
      const list = await get<PushDevices>('/api/panel/push')
      setDevices(list.devices)
      if (!k.configured) return setState('not_configured')
      if (!supported()) return setState('unsupported')
      if (Notification.permission === 'denied') return setState('denied')
      const read = await readThisBrowser('/api/panel/push/status')
      seen.current = read.endpoint
      setState(read.owned ? 'on' : 'off')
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
      // What the browser got while the permission was asked is not this control's to replace: it reads again.
      const sub = await freshSubscription(key.publicKey)
      if (sub) await post('/api/panel/push/subscribe', sub.toJSON())
    })

  const turnOff = () => run(() => releaseThisBrowser('/api/panel/push/unsubscribe', seen.current))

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
  /** The endpoint the control last read as this sign-in's own, or null. */
  const seen = useRef<string | null>(null)
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    seen.current = null
    try {
      const answer = await get<BoardPush>('/api/requests/push')
      setPush(answer)
      // A person cannot configure the server: with no keys there is nothing to offer.
      if (!answer?.key?.configured) return setState('hidden')
      if (!supported()) return setState('unsupported')
      if (Notification.permission === 'denied') return setState('denied')
      const read = await readThisBrowser('/api/requests/push/status')
      seen.current = read.endpoint
      setState(read.owned ? 'on' : 'off')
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
      if (sub) await post('/api/requests/push/subscribe', sub.toJSON())
    })

  const turnOff = () =>
    run(() => releaseThisBrowser('/api/requests/push/unsubscribe', seen.current))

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
