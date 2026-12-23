import { Badge, Button } from '@getloopscale/ui'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { PushDevices, PushKey } from '../../shared/push'
import { get, post } from '../lib/api'
import { useCopy } from '../lib/copy'
import { pushStatus, refreshPushIdentity, watchPushIdentity } from '../lib/push-identity'

type State = 'unknown' | 'loading' | 'unsupported' | 'not_configured' | 'denied' | 'off' | 'on'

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
 * Web Push on this device: turn it on or off, send a test, and see or remove the devices subscribed. The
 * browser holds the subscription; the server keeps its address and keys, and only the public key reaches here.
 */
export function PushNotifications({ board }: { board?: 'pm' | 'requester' } = {}) {
  const base = board ? '/api/requests/push' : '/api/panel/push'
  const [allRequests, setAllRequests] = useState(false)
  const generation = useRef(0)
  const { t } = useCopy()
  const c = t.setup.push
  const [state, setState] = useState<State>('loading')
  const [key, setKey] = useState<PushKey>()
  const [devices, setDevices] = useState<PushDevices['devices']>([])
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const current = ++generation.current
    try {
      if (board && !supported()) return setState('unsupported')
      const k = await get<PushKey>(base + '/key')
      const list = board ? undefined : await get<PushDevices>('/api/panel/push')
      if (current !== generation.current) return
      setKey(k)
      if (list) setDevices(list.devices)
      if (!k.configured) return setState('not_configured')
      if (!supported()) return setState('unsupported')
      if (Notification.permission === 'denied') return setState('denied')
      const existing = await (await registration()).pushManager.getSubscription()
      const status = existing && (await pushStatus(existing))
      if (current !== generation.current) return
      setAllRequests(status && status.id !== null ? status.allRequests : false)
      setState(status && status.id !== null ? 'on' : 'off')
    } catch (error) {
      if (current !== generation.current) return
      setMessage(error instanceof Error ? error.message : String(error))
      setState('unknown')
    }
  }, [board, base])

  useEffect(() => {
    const recheck = () => {
      setState('loading')
      setAllRequests(false)
      setDevices([])
      setMessage(undefined)
      setBusy(false)
      void load()
    }
    recheck()
    const stop = watchPushIdentity(recheck)
    return () => {
      generation.current++
      stop()
    }
  }, [load])

  async function run(work: (current: () => boolean) => Promise<void>) {
    const started = generation.current
    const current = () => started === generation.current
    setBusy(true)
    setMessage(undefined)
    try {
      await work(current)
      if (current()) {
        setBusy(false)
        await load()
      }
    } catch (error) {
      if (!current()) return
      setMessage(error instanceof Error ? error.message : String(error))
      setBusy(false)
    }
  }

  const turnOn = () =>
    run(async (current) => {
      if (!key?.configured) return
      if ((await Notification.requestPermission()) !== 'granted') return
      if (!current()) return
      const ready = await registration()
      if (!current()) return
      const sub = await ready.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(key.publicKey) as BufferSource,
      })
      if (!current()) return
      const { endpoint, keys } = sub.toJSON()
      await post(
        base + '/subscribe',
        board ? { endpoint, keys, allRequests: board === 'pm' && allRequests } : sub.toJSON(),
      )
      void refreshPushIdentity(true)
    })

  const turnOff = () =>
    run(async (current) => {
      const sub = await (await registration()).pushManager.getSubscription()
      if (!sub || !current()) return
      const result = await post<{ ok: boolean }>(base + '/unsubscribe', { endpoint: sub.endpoint })
      if (result.ok && current()) await sub.unsubscribe()
      void refreshPushIdentity(true)
    })

  const test = () =>
    run(async (current) => {
      const result = await post<{ sent: number }>('/api/panel/push/test')
      if (current()) setMessage(c.testResult(result.sent))
    })

  const remove = (id: number) =>
    run(async () => {
      await post('/api/panel/push/unsubscribe', { id })
      void refreshPushIdentity(true)
    })

  if (state === 'loading') return null
  const tone = state === 'on' ? 'success' : state === 'not_configured' ? 'warning' : 'outline'
  const status =
    state === 'unknown'
      ? c.unknown
      : state === 'on'
        ? c.on
        : state === 'not_configured'
          ? c.notConfigured
          : c.off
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
        {state === 'unknown' ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              setMessage(undefined)
              void load()
            }}
          >
            {c.retry}
          </Button>
        ) : null}
        {board === 'pm' && (state === 'off' || state === 'on') ? (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              disabled={busy}
              checked={allRequests}
              onChange={(event) => {
                const next = event.target.checked
                if (state === 'off') return setAllRequests(next)
                void run(async (current) => {
                  const sub = await (await registration()).pushManager.getSubscription()
                  if (!sub || !current()) return
                  const { endpoint, keys } = sub.toJSON()
                  await post(base + '/subscribe', { endpoint, keys, allRequests: next })
                  void refreshPushIdentity(true)
                })
              }}
            />
            {c.allRequests}
          </label>
        ) : null}
        {state === 'off' ? (
          <Button size="sm" className="ml-auto" disabled={busy} onClick={turnOn}>
            {c.turnOn}
          </Button>
        ) : null}
        {state === 'on' ? (
          <span className="ml-auto flex gap-2">
            {!board ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={test}>
                {c.sendTest}
              </Button>
            ) : null}
            <Button size="sm" variant="secondary" disabled={busy} onClick={turnOff}>
              {c.turnOff}
            </Button>
          </span>
        ) : null}
      </div>
      {state === 'unsupported' ? <p className="text-muted-foreground">{c.unsupported}</p> : null}
      {!board && state === 'not_configured' ? (
        <p className="text-muted-foreground">{c.notConfiguredHelp}</p>
      ) : null}
      {state === 'denied' ? <p className="text-muted-foreground">{c.denied}</p> : null}
      {message ? <p role="status">{message}</p> : null}
      {!board && state !== 'not_configured' ? (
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
