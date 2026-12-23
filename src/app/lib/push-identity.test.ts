import { afterEach, expect, it, vi } from 'vitest'

import { changePushIdentity } from './push-identity'

afterEach(() => vi.unstubAllGlobals())

it('dismisses previous notifications under the worker lock before changing the session without messaging or cache access', async () => {
  const calls: string[] = []
  vi.stubGlobal('navigator', {
    locks: {
      request: async (name: string, run: () => Promise<void>) => {
        calls.push(name)
        await run()
        calls.push('released')
      },
    },
    serviceWorker: {
      getRegistration: async () => ({
        getNotifications: async () => [{ close: () => calls.push('closed') }],
      }),
    },
  })
  vi.stubGlobal('caches', { open: vi.fn().mockRejectedValue(new Error('storage blocked')) })
  await changePushIdentity(async () => {
    calls.push('changed')
  })
  expect(calls).toEqual(['loopfactory-push-session', 'closed', 'changed', 'released'])
  expect(caches.open).not.toHaveBeenCalled()
})

it('allows sign-in in browsers without push or locks', async () => {
  vi.stubGlobal('navigator', {})
  expect(await changePushIdentity(async () => true)).toBe(true)
})
