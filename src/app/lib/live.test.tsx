// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { announceChange, onStreamOpen, subscribe, useResource } from './live'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('reload', () => {
  it('settles once the read ended, keeping a failure in error or signedOut', async () => {
    const answers = [
      new Response(JSON.stringify({ n: 1 })),
      new Response(JSON.stringify({ error: 'boom' }), { status: 500 }),
      new Response(JSON.stringify({ error: 'boom' }), { status: 500 }),
      new Response('{}', { status: 401 }),
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answers.shift()!),
    )
    const { result } = renderHook(() =>
      useResource<{ n: number }>('/z', { stream: false, everyMs: 600_000 }),
    )
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }))

    await act(() => result.current.reload())
    const shown = result.current.error
    expect(shown).toBeTruthy()
    await act(() => result.current.reload())
    expect(result.current.error).toBe(shown)
    await act(() => result.current.reload())
    expect(result.current.signedOut).toBe(true)
    expect(result.current.data).toEqual({ n: 1 })
  })

  it('keeps the status of a failed read, and forgets it once a read succeeds (#1603)', async () => {
    const answers = [new Response('', { status: 404 }), new Response(JSON.stringify({ n: 2 }))]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answers.shift()!),
    )
    const { result } = renderHook(() =>
      useResource<{ n: number }>('/z', { stream: false, everyMs: 600_000 }),
    )
    await waitFor(() => expect(result.current.status).toBe(404))
    expect(result.current.error).toBe('404')

    await act(() => result.current.reload())
    expect(result.current.data).toEqual({ n: 2 })
    expect(result.current.status).toBeUndefined()
    expect(result.current.error).toBeUndefined()
  })
})

describe('announceChange', () => {
  it('makes every resource on the page read again now, even the ones that never poll fast', async () => {
    let served = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ n: ++served }))),
    )
    const { result } = renderHook(() =>
      useResource<{ n: number }>('/x', { stream: false, everyMs: 600_000 }),
    )
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }))

    act(() => announceChange())

    await waitFor(() => expect(result.current.data).toEqual({ n: 2 }))
  })

  it('stops reaching a resource that left the page', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetchMock)
    const { unmount } = renderHook(() => useResource('/y', { stream: false, everyMs: 600_000 }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    unmount()
    announceChange()
    await new Promise((r) => setTimeout(r, 20))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('useResource', () => {
  it('treats a text 401 response as signed out', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 })),
    )
    const { result } = renderHook(() => useResource('/z', { stream: false, everyMs: 600_000 }))
    await waitFor(() => expect(result.current.signedOut).toBe(true))
    expect(result.current.error).toBeUndefined()
  })
})

describe('answers that arrive out of order', () => {
  function deferred() {
    const replies: ((body: unknown, status?: number) => void)[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            replies.push((body, status = 200) =>
              resolve(new Response(JSON.stringify(body), { status })),
            )
          }),
      ),
    )
    return replies
  }

  it('keeps the newer answer when an older read answers last', async () => {
    const replies = deferred()
    const { result } = renderHook(() =>
      useResource<{ n: number }>('/o', { stream: false, everyMs: 600_000 }),
    )
    await waitFor(() => expect(replies).toHaveLength(1))
    let fresh: Promise<boolean> | undefined
    act(() => {
      fresh = result.current.refresh()
    })
    await waitFor(() => expect(replies).toHaveLength(2))

    await act(async () => replies[1]!({ n: 2 }))
    expect(await fresh).toBe(true)
    expect(result.current.data).toEqual({ n: 2 })

    await act(async () => replies[0]!({ n: 1 }))
    expect(result.current.data).toEqual({ n: 2 })
  })

  it('shows no error from an older read once a newer one answered', async () => {
    const replies = deferred()
    const { result } = renderHook(() =>
      useResource<{ n: number }>('/p', { stream: false, everyMs: 600_000 }),
    )
    await waitFor(() => expect(replies).toHaveLength(1))
    act(() => {
      void result.current.reload()
    })
    await waitFor(() => expect(replies).toHaveLength(2))
    await act(async () => replies[1]!({ n: 2 }))
    await act(async () => replies[0]!({ error: 'boom', message: 'boom' }, 500))
    expect(result.current.error).toBeUndefined()
    expect(result.current.data).toEqual({ n: 2 })
  })

  it('says a refresh that failed did not bring fresh data', async () => {
    const replies = deferred()
    const { result } = renderHook(() =>
      useResource<{ n: number }>('/q', { stream: false, everyMs: 600_000 }),
    )
    await waitFor(() => expect(replies).toHaveLength(1))
    await act(async () => replies[0]!({ n: 1 }))
    let fresh: Promise<boolean> | undefined
    act(() => {
      fresh = result.current.refresh()
    })
    await waitFor(() => expect(replies).toHaveLength(2))
    await act(async () => replies[1]!({ error: 'boom', message: 'boom' }, 500))
    expect(await fresh).toBe(false)
    expect(result.current.data).toEqual({ n: 1 })
  })
})

describe('onStreamOpen', () => {
  it('fires each time the shared stream connects, and stops after its cleanup', () => {
    const sources: { onopen?: () => void; onmessage?: unknown; close: () => void }[] = []
    vi.stubGlobal(
      'EventSource',
      class {
        onopen?: () => void
        close() {}
        constructor() {
          sources.push(this)
        }
      },
    )
    const opened = vi.fn()
    const stop = onStreamOpen(opened)
    const leave = subscribe(() => {})
    sources[0]!.onopen?.()
    sources[0]!.onopen?.()
    expect(opened).toHaveBeenCalledTimes(2)
    stop()
    sources[0]!.onopen?.()
    expect(opened).toHaveBeenCalledTimes(2)
    leave()
  })
})

describe('useResource when its path changes', () => {
  function deferredFetch() {
    const pending = new Map<
      string,
      { resolve: (r: Response) => void; reject: (e: unknown) => void }
    >()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (url: string) =>
          new Promise<Response>((resolve, reject) => pending.set(url, { resolve, reject })),
      ),
    )
    return pending
  }
  const json = (value: unknown) => new Response(JSON.stringify(value))

  function mount() {
    return renderHook(
      ({ path }: { path: string }) =>
        useResource<{ task: string }>(path, { stream: false, everyMs: 600_000 }),
      { initialProps: { path: '/tasks/a' } },
    )
  }

  it('shows nothing of the first path while the second one loads', async () => {
    const pending = deferredFetch()
    const { result, rerender } = mount()
    await act(async () => pending.get('/tasks/a')!.resolve(json({ task: 'a' })))
    await waitFor(() => expect(result.current.data).toEqual({ task: 'a' }))

    rerender({ path: '/tasks/b' })

    expect(result.current.data).toBeUndefined()
    await act(async () => pending.get('/tasks/b')!.resolve(json({ task: 'b' })))
    await waitFor(() => expect(result.current.data).toEqual({ task: 'b' }))
  })

  it('drops a late answer for the first path', async () => {
    const pending = deferredFetch()
    const { result, rerender } = mount()
    rerender({ path: '/tasks/b' })
    await act(async () => pending.get('/tasks/b')!.resolve(json({ task: 'b' })))
    await waitFor(() => expect(result.current.data).toEqual({ task: 'b' }))

    await act(async () => pending.get('/tasks/a')!.resolve(json({ task: 'a' })))
    await new Promise((r) => setTimeout(r, 20))

    expect(result.current.data).toEqual({ task: 'b' })
  })

  it('drops a late error for the first path', async () => {
    const pending = deferredFetch()
    const { result, rerender } = mount()
    rerender({ path: '/tasks/b' })
    await act(async () => pending.get('/tasks/b')!.resolve(json({ task: 'b' })))
    await waitFor(() => expect(result.current.data).toEqual({ task: 'b' }))

    await act(async () => pending.get('/tasks/a')!.reject(new Error('a failed')))
    await new Promise((r) => setTimeout(r, 20))

    expect(result.current.error).toBeUndefined()
    expect(result.current.data).toEqual({ task: 'b' })
  })

  it('reads the current path when an older reload is called', async () => {
    const fetchMock = vi.fn(async (url: string) => json({ task: url }))
    vi.stubGlobal('fetch', fetchMock)
    const { result, rerender } = mount()
    const first = result.current.reload
    rerender({ path: '/tasks/b' })
    await waitFor(() => expect(result.current.data).toEqual({ task: '/tasks/b' }))

    await act(() => first())

    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith('/tasks/b', expect.anything()))
  })
})

describe('a stream closed for good', () => {
  type Fake = {
    readyState: number
    closed: boolean
    onopen?: () => void
    onerror?: () => void
    close: () => void
  }
  function fakeSources() {
    const sources: Fake[] = []
    vi.stubGlobal(
      'EventSource',
      class {
        static CLOSED = 2
        readyState = 0
        closed = false
        onopen?: () => void
        onerror?: () => void
        close() {
          this.closed = true
          this.readyState = 2
        }
        constructor() {
          sources.push(this)
        }
      },
    )
    return sources
  }
  const fail = (s: Fake) => {
    s.readyState = 2
    s.onerror?.()
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('is opened again after a second, then after twice as long each time, up to 30 seconds', () => {
    vi.useFakeTimers()
    const sources = fakeSources()
    const leave = subscribe(() => {})
    const waits: number[] = []
    for (let i = 0; i < 7; i++) {
      fail(sources.at(-1)!)
      expect(sources.at(-1)!.closed).toBe(true)
      const before = sources.length
      let waited = 0
      while (sources.length === before) {
        vi.advanceTimersByTime(500)
        waited += 500
      }
      waits.push(waited)
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])
    leave()
  })

  it('waits a second again once a connection opened', () => {
    vi.useFakeTimers()
    const sources = fakeSources()
    const leave = subscribe(() => {})
    fail(sources[0]!)
    vi.advanceTimersByTime(1_000)
    fail(sources[1]!)
    vi.advanceTimersByTime(2_000)
    expect(sources).toHaveLength(3)
    sources[2]!.onopen?.()
    fail(sources[2]!)
    vi.advanceTimersByTime(1_000)
    expect(sources).toHaveLength(4)
    leave()
  })

  it('is left to the browser while it is only reconnecting', () => {
    vi.useFakeTimers()
    const sources = fakeSources()
    const leave = subscribe(() => {})
    sources[0]!.onerror?.()
    vi.advanceTimersByTime(60_000)
    expect(sources).toHaveLength(1)
    expect(sources[0]!.closed).toBe(false)
    leave()
  })

  it('is not opened again once the last listener left', () => {
    vi.useFakeTimers()
    const sources = fakeSources()
    const leave = subscribe(() => {})
    fail(sources[0]!)
    leave()
    vi.advanceTimersByTime(60_000)
    expect(sources).toHaveLength(1)

    const back = subscribe(() => {})
    expect(sources).toHaveLength(2)
    back()
    expect(sources[1]!.closed).toBe(true)
  })
})

describe('a resource that is not enabled', () => {
  const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)))

  function countSources() {
    const opened: { closed: boolean }[] = []
    vi.stubGlobal(
      'EventSource',
      class {
        static CLOSED = 2
        closed = false
        close() {
          this.closed = true
        }
        constructor() {
          opened.push(this)
        }
      },
    )
    return opened
  }

  it('reads nothing, polls nothing and opens no stream', async () => {
    const fetchMock = vi.fn(async () => new Response('{"n":1}'))
    vi.stubGlobal('fetch', fetchMock)
    const sources = countSources()
    const { result } = renderHook(() => useResource('/off', { enabled: false, everyMs: 10 }))
    await pause(60)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sources).toHaveLength(0)
    expect(result.current).toMatchObject({ data: undefined, error: undefined, signedOut: false })
    await act(async () => {
      expect(await result.current.refresh()).toBe(false)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('starts reading, polling and listening once enabled, and stops and forgets once disabled', async () => {
    let served = 0
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ n: ++served })))
    vi.stubGlobal('fetch', fetchMock)
    const sources = countSources()
    const { result, rerender } = renderHook(
      ({ enabled }) => useResource<{ n: number }>('/on', { enabled, everyMs: 20 }),
      { initialProps: { enabled: false } },
    )

    rerender({ enabled: true })
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(result.current.data).toBeDefined())
    expect(sources).toHaveLength(1)

    rerender({ enabled: false })
    expect(result.current.data).toBeUndefined()
    expect(sources[0]!.closed).toBe(true)
    const calls = fetchMock.mock.calls.length
    await pause(80)
    act(() => announceChange())
    expect(fetchMock).toHaveBeenCalledTimes(calls)
    expect(result.current.data).toBeUndefined()
  })

  it('drops a read that was in flight when it was disabled', async () => {
    let answer: (r: Response) => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    )
    const { result, rerender } = renderHook(
      ({ enabled }) => useResource('/late', { enabled, stream: false, everyMs: 600_000 }),
      { initialProps: { enabled: true } },
    )
    rerender({ enabled: false })
    answer(new Response('{"n":1}'))
    await pause(10)
    expect(result.current.data).toBeUndefined()
  })

  it('reads once and never again when everyMs is 0', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetchMock)
    renderHook(() => useResource('/once', { stream: false, everyMs: 0 }))
    await pause(60)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
