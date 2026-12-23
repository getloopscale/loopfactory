import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import { describe, expect, it, vi } from 'vitest'

import { SIGNED_IN_CACHE, SIGNED_IN_KEY } from './lib/push-identity'

const root = join(__dirname, '..', '..')
const read = (file: string) => readFileSync(join(root, file), 'utf8')

/** A window the worker can find: where it is, and whether it was focused or sent elsewhere. */
const windowAt = (url: string) => ({ url, focus: vi.fn(async () => 'focused'), navigate: vi.fn() })

/** Runs the worker with fake clients and clicks a notification that links to `url`. */
async function click(url: string, windows: ReturnType<typeof windowAt>[]) {
  const listeners = new Map<string, (event: unknown) => void>()
  const openWindow = vi.fn(async () => 'opened')
  const self = {
    location: { origin: 'https://panel.test' },
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    clients: { matchAll: async () => windows, openWindow },
  }
  runInNewContext(read('public/sw.js'), { self, URL })
  let done: Promise<unknown> = Promise.resolve()
  listeners.get('notificationclick')!({
    notification: { close: vi.fn(), data: { url } },
    waitUntil: (promise: Promise<unknown>) => (done = promise),
  })
  return { result: await done, openWindow }
}

/** Delivers `payload` to the worker in a browser signed in as `signedIn` (null: nobody), and says what it showed. */
async function push(payload: Record<string, unknown>, signedIn: string | null) {
  const listeners = new Map<string, (event: unknown) => void>()
  const showNotification = vi.fn(async (_title: string, _options: unknown) => undefined)
  const self = {
    location: { origin: 'https://panel.test' },
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    registration: { showNotification },
  }
  const opened: string[] = []
  const caches = {
    open: async (name: string) => {
      opened.push(name)
      return {
        match: async (key: string) =>
          signedIn !== null && key === SIGNED_IN_KEY ? new Response(signedIn) : undefined,
      }
    },
  }
  runInNewContext(read('public/sw.js'), { self, URL, caches })
  let done: Promise<unknown> = Promise.resolve()
  listeners.get('push')!({
    data: { json: () => payload },
    waitUntil: (promise: Promise<unknown>) => (done = promise),
  })
  await done
  expect(opened.every((name) => name === SIGNED_IN_CACHE)).toBe(true)
  return showNotification.mock.calls
}

const request = {
  title: 'Your request needs your answer',
  body: 'Export to CSV',
  url: 'https://panel.test/requests',
  tag: 'request-4',
}

describe('a push (#1196)', () => {
  it('shows its content while the browser is signed in as the one it names', async () => {
    expect(await push({ ...request, for: 'person:1' }, 'person:1')).toEqual([
      [
        request.title,
        expect.objectContaining({
          body: request.body,
          tag: request.tag,
          data: { url: request.url },
        }),
      ],
    ])
    const owner = await push({ ...request, title: 'A task failed', for: 'owner' }, 'owner')
    expect(owner[0][0]).toBe('A task failed')
  })

  it('shows nothing of it once another signed in on the browser, owner or person', async () => {
    for (const [named, signedIn] of [
      ['person:1', 'person:2'],
      ['owner', 'person:1'],
      ['person:1', 'owner'],
    ]) {
      const shown = await push({ ...request, for: named }, signedIn)
      expect(shown).toHaveLength(1)
      expect(shown[0][0]).toBe('LoopFactory')
      expect(JSON.stringify(shown)).not.toContain('Export to CSV')
      expect(JSON.stringify(shown)).not.toContain('/requests')
    }
  })

  it('shows nothing of it once the browser signed out, or when it names nobody', async () => {
    for (const [payload, signedIn] of [
      [{ ...request, for: 'person:1' }, null],
      [request, 'person:1'],
    ] as const) {
      const shown = await push(payload, signedIn)
      expect(shown[0][0]).toBe('LoopFactory')
      expect(JSON.stringify(shown)).not.toContain('Export to CSV')
    }
  })
})

describe('a push without a title', () => {
  it('is shown as LoopFactory, still grouped by its tag', async () => {
    const shown = await push({ body: 'b', url: '/', for: 'owner' }, 'owner')
    expect(shown).toEqual([['LoopFactory', expect.objectContaining({ tag: 'aifactory' })]])
  })

  it('is shown with no content by a browser without Cache Storage', async () => {
    const listeners = new Map<string, (event: unknown) => void>()
    const showNotification = vi.fn(async () => undefined)
    const self = {
      location: { origin: 'https://panel.test' },
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, listener),
      registration: { showNotification },
    }
    runInNewContext(read('public/sw.js'), { self, URL })
    let done: Promise<unknown> = Promise.resolve()
    listeners.get('push')!({
      data: { json: () => ({ ...request, for: 'owner' }) },
      waitUntil: (promise: Promise<unknown>) => (done = promise),
    })
    await done
    expect(showNotification).toHaveBeenCalledWith(
      'LoopFactory',
      expect.objectContaining({ body: 'Sign in to see this notification.' }),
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
