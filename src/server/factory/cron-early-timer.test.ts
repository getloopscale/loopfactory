import { afterEach, describe, expect, it, vi } from 'vitest'

import { createCronScheduler, type CronLock } from 'loopzero/server/cron'

/**
 * A Node timer may fire a millisecond before the time it was set for. The scheduler used to compute the next
 * tick from that moment, got the same tick back with no delay, and fired it twice: the first acquire was then
 * superseded and the second lost the lock row, so the handler never ran (getloopscale/loopzero#214). Production
 * lost 883 ticks a day this way, the self-deploy passes after a staging gate among them. `patches/loopzero@0.8.0.patch`
 * holds the fix until a LoopZero release has it; this test fails if an upgrade drops it.
 */
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a cron whose timer fires early', () => {
  it('runs the tick once, through the lock', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-24T18:49:59.000Z') })
    const fakeSetTimeout = globalThis.setTimeout
    // Every timer fires 1 ms before the time it was set for.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) =>
      fakeSetTimeout(() => {
        if ((ms ?? 0) > 0) vi.setSystemTime(Date.now() - 1)
        cb()
      }, ms)) as typeof setTimeout)
    const rows = new Set<string>()
    const lock: CronLock = {
      acquire: (name, at) => {
        const key = `${name}@${at.toISOString()}`
        const won = !rows.has(key)
        rows.add(key)
        // A Postgres lock answers in a few milliseconds, not in the same turn of the event loop.
        return new Promise((answer) => fakeSetTimeout(() => answer(won), 5))
      },
    }
    const ran: string[] = []
    const scheduler = createCronScheduler(
      [
        {
          name: 'deploy',
          schedule: '*/10 * * * *',
          concurrency: 'forbid',
          handler: ({ scheduledAt }) => {
            ran.push(scheduledAt.toISOString())
          },
        },
      ],
      { lock },
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    scheduler.start()

    await vi.advanceTimersByTimeAsync(1_500)
    scheduler.stop()

    expect(ran).toEqual(['2026-12-24T18:50:00.000Z'])
    expect(warn).not.toHaveBeenCalled()
  })
})
