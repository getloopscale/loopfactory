import { useCallback, useEffect, useRef, useState } from 'react'

import type { StreamEvent } from '../../shared/panel'

import { ApiError, get } from './api'

type Listener = (event: StreamEvent) => void

const listeners = new Set<Listener>()
const openListeners = new Set<() => void>()
let source: EventSource | undefined
let retry: ReturnType<typeof setTimeout> | undefined

const FIRST_RETRY_MS = 1_000
const LAST_RETRY_MS = 30_000
let retryMs = FIRST_RETRY_MS

function connect() {
  const opened = new EventSource('/api/panel/stream')
  source = opened
  opened.onopen = () => {
    retryMs = FIRST_RETRY_MS
    for (const each of openListeners) each()
  }
  opened.onmessage = (message) => {
    const event = JSON.parse(message.data) as StreamEvent
    for (const each of listeners) each(event)
  }
  // A browser retries a dropped stream by itself, but not one answered with an error: it closes that one
  // for good. The page then opens another, waiting longer each time until a connection opens.
  opened.onerror = () => {
    if (source !== opened || opened.readyState !== EventSource.CLOSED) return
    opened.close()
    source = undefined
    const wait = retryMs
    retryMs = Math.min(retryMs * 2, LAST_RETRY_MS)
    retry = setTimeout(() => {
      retry = undefined
      if (listeners.size > 0 && !source) connect()
    }, wait)
  }
}

/**
 * One stream for the whole page. Every resource on the page listens to it, instead of each opening
 * its own: a browser allows only six connections to one host, and a stream that never ends holds one.
 */
export function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  if (!source && !retry && typeof EventSource !== 'undefined') connect()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      clearTimeout(retry)
      retry = undefined
      retryMs = FIRST_RETRY_MS
      source?.close()
      source = undefined
    }
  }
}

/** Calls `listener` each time the shared stream connects or reconnects: what came in the gap is read again. */
export function onStreamOpen(listener: () => void): () => void {
  openListeners.add(listener)
  return () => {
    openListeners.delete(listener)
  }
}

const changeListeners = new Set<() => void>()

/**
 * Says that something was changed from outside the page, by a guide for example, so every resource on the
 * page reads again now instead of at its next turn: the owner sees the change where they are looking.
 */
export function announceChange() {
  for (const listener of changeListeners) listener()
}

export type Resource<T> = {
  data: T | undefined
  error: string | undefined
  /** The HTTP status of the last failed read, such as 404 for a task that does not exist. */
  status?: number
  /** True when the API said nobody is signed in. */
  signedOut: boolean
  /** Reads again; settles once the read ended, whatever it answered (an error lands in `error` or `signedOut`). */
  reload: () => Promise<void>
  /**
   * Reads again and resolves once what the page holds is at least as new as this read: `true` then,
   * `false` when the read failed or the resource left the page.
   */
  refresh: () => Promise<boolean>
}

type Loaded<T> = {
  path: string
  data: T | undefined
  error: string | undefined
  status?: number
  signedOut: boolean
}

const nothing = <T>(path: string): Loaded<T> => ({
  path,
  data: undefined,
  error: undefined,
  signedOut: false,
})

/** What was read for `path`, or nothing yet when what is kept was read for another path. */
function samePath<T>(loaded: Loaded<T>, path: string): Loaded<T> {
  return loaded.path === path ? loaded : nothing(path)
}

/**
 * Loads `path` and keeps it fresh: every stage change the server announces reloads it, and a slow
 * timer covers what the stream does not carry (cost grows while an agent works) and a stream that
 * dropped. `only` limits the reload to the events of one task. `everyMs: 0` reads once, with no timer.
 * A resource that is not `enabled` reads nothing, polls nothing, does not listen to the stream and holds
 * nothing: the panel's API refuses everyone but the owner, so nothing asks it before a session exists.
 */
export function useResource<T>(
  path: string,
  {
    only,
    everyMs = 10_000,
    stream = true,
    enabled = true,
  }: { only?: number; everyMs?: number; stream?: boolean; enabled?: boolean } = {},
): Resource<T> {
  // What was read is kept with the path it was read for, so a page whose path changed never shows the last one's.
  const [state, setState] = useState<Loaded<T>>(() => nothing(path))
  // Every read is numbered, and an answer older than the one already shown is dropped: a slow poll that
  // started before a save must not put back what the save replaced.
  const asked = useRef(0)
  const shown = useRef(0)
  // The reader of the effect that is running now: `reload` from an earlier render reaches the current path.
  const current = useRef<() => Promise<boolean>>(() => Promise.resolve(false))
  const refresh = useCallback((): Promise<boolean> => current.current(), [])
  const reload = useCallback(async (): Promise<void> => {
    await current.current()
  }, [])

  useEffect(() => {
    if (!enabled) {
      // What was read while enabled is not shown once disabled, nor when it is enabled again.
      current.current = () => Promise.resolve(false)
      setState(nothing(path))
      return
    }
    // One flag per effect: an answer to a request of an earlier path or a page that left is dropped.
    let alive = true
    const read = async (): Promise<boolean> => {
      const mine = ++asked.current
      try {
        const value = await get<T>(path)
        if (!alive) return false
        if (mine < shown.current) return true
        shown.current = mine
        setState({ path, data: value, error: undefined, signedOut: false })
        return true
      } catch (e: unknown) {
        if (!alive || mine < shown.current) return false
        const failure =
          e instanceof ApiError && (e.status === 403 || e.status === 401)
            ? { signedOut: true }
            : {
                error: e instanceof Error ? e.message : String(e),
                status: e instanceof ApiError ? e.status : undefined,
              }
        setState((last) => ({ ...samePath(last, path), ...failure }))
        return false
      }
    }
    current.current = read
    void read()
    const timer = everyMs > 0 ? setInterval(() => void read(), everyMs) : undefined
    let pending: ReturnType<typeof setTimeout> | undefined
    // A page that asks GitHub for its data does not reload on every stage change of every task.
    const unsubscribe = stream
      ? subscribe((event) => {
          // An agent's steps come many a second; only a stage change is worth reading the page again.
          if (event.type !== 'stage') return
          if (only !== undefined && event.taskId !== only) return
          clearTimeout(pending)
          pending = setTimeout(() => void read(), 150)
        })
      : () => {}
    changeListeners.add(read)
    return () => {
      changeListeners.delete(read)
      alive = false
      clearInterval(timer)
      clearTimeout(pending)
      unsubscribe()
    }
  }, [path, only, everyMs, stream, enabled])

  const kept = enabled ? samePath(state, path) : nothing<T>(path)
  return {
    data: kept.data,
    error: kept.error,
    status: kept.status,
    signedOut: kept.signedOut,
    reload,
    refresh,
  }
}
