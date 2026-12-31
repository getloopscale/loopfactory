import { describe, expect, it } from 'vitest'

import { LoopTraceRateLimited } from './evaluators'

import {
  admitExport,
  DEFAULT_RETRY_AFTER_MS,
  deferSeconds,
  EXPORT_MAX_ATTEMPTS,
  gateAfter,
  limitOf,
  MAX_WAIT_MS,
  parseGate,
  PROBE_GAP_MS,
  sendUnderLimit,
  TraceRateLimited,
  waitKey,
  WAIT_SPREAD_MS,
  type Admitted,
  type LimitDeps,
  type TraceGate,
} from './rate-limit'

const NOW = new Date('2026-12-30T10:00:00Z')
const at = (ms: number) => new Date(NOW.getTime() + ms)
const HOST = 'app.getloopscale.com'

describe('limitOf', () => {
  it('reads a 429 as a wait of its Retry-After', () => {
    expect(limitOf(429, '30', NOW)).toBe(30_000)
    expect(limitOf(429, 'Wed, 30 Dec 2026 10:02:00 GMT', NOW)).toBe(120_000)
  })

  it('waits the default on a 429 with no Retry-After, or one it cannot read', () => {
    expect(limitOf(429, null, NOW)).toBe(DEFAULT_RETRY_AFTER_MS)
    expect(limitOf(429, 'soon', NOW)).toBe(DEFAULT_RETRY_AFTER_MS)
  })

  it('reads a 503 as a wait only when it says when to come back', () => {
    expect(limitOf(503, '12', NOW)).toBe(12_000)
    expect(limitOf(503, null, NOW)).toBeUndefined()
    expect(limitOf(503, ' ', NOW)).toBeUndefined()
  })

  it('reads no other answer as a wait', () => {
    expect(limitOf(500, '30', NOW)).toBeUndefined()
    expect(limitOf(401, null, NOW)).toBeUndefined()
  })

  it('never waits longer than MAX_WAIT_MS', () => {
    expect(limitOf(429, '86400', NOW)).toBe(MAX_WAIT_MS)
  })
})

describe('the gate of a destination', () => {
  it('starts at the refusal and ends after its wait', () => {
    expect(gateAfter(null, HOST, 30_000, NOW)).toEqual({
      destination: HOST,
      until: at(30_000).toISOString(),
      since: NOW.toISOString(),
    })
  })

  it('is never shortened by a later refusal, and keeps when it started', () => {
    const first = gateAfter(null, HOST, 60_000, NOW)
    expect(gateAfter(first, HOST, 5_000, at(1_000))).toEqual(first)
    expect(gateAfter(first, HOST, 120_000, at(1_000))).toEqual({
      ...first,
      until: at(121_000).toISOString(),
    })
  })

  it('starts over for another destination', () => {
    const other = gateAfter(null, 'old.example.com', 600_000, NOW)
    expect(gateAfter(other, HOST, 30_000, at(1_000)).since).toBe(at(1_000).toISOString())
  })

  it('makes every export wait while it holds', () => {
    const gate = gateAfter(null, HOST, 30_000, NOW)
    expect(admitExport(gate, HOST, at(29_999))).toEqual({ kind: 'wait', until: at(30_000) })
  })

  it('lets one export probe once it ended, and holds the others PROBE_GAP_MS more', () => {
    const gate = gateAfter(null, HOST, 30_000, NOW)
    expect(admitExport(gate, HOST, at(30_000))).toEqual({
      kind: 'probe',
      next: { ...gate, until: at(30_000 + PROBE_GAP_MS).toISOString() },
    })
  })

  it('holds nothing for another destination, nor when there is none or it cannot be read', () => {
    const gate = gateAfter(null, 'old.example.com', 30_000, NOW)
    expect(admitExport(gate, HOST, NOW)).toEqual({ kind: 'go' })
    expect(admitExport(null, HOST, NOW)).toEqual({ kind: 'go' })
    expect(admitExport({ ...gate, destination: HOST, until: 'x' }, HOST, NOW)).toEqual({
      kind: 'go',
    })
  })

  it('reads back what it stores, and nothing else', () => {
    const gate = gateAfter(null, HOST, 30_000, NOW)
    expect(parseGate(JSON.stringify(gate))).toEqual(gate)
    expect(parseGate(undefined)).toBeNull()
    expect(parseGate('not json')).toBeNull()
    expect(parseGate('{"until":"x"}')).toBeNull()
  })
})

describe('deferSeconds and waitKey', () => {
  it('waits to the end of the gate plus the spread, in whole seconds, at least one', () => {
    expect(deferSeconds(at(30_000), NOW, 0)).toBe(30)
    expect(deferSeconds(at(30_000), NOW, 1_500)).toBe(32)
    expect(deferSeconds(NOW, NOW, 0)).toBe(1)
  })

  it('gives each wait a key of its own, never the export key', () => {
    expect(waitKey(7, NOW, 0.1)).not.toBe(waitKey(7, NOW, 0.2))
    expect(waitKey(7, NOW, 0.1)).not.toBe('trace-7')
  })
})

/** A gate in memory, with the store's rules: one export claims the probe of a gate that ended. */
function memoryGate() {
  let gate: TraceGate | null = null
  return {
    get: () => gate,
    async admit(destination: string, now: Date): Promise<Admitted> {
      const admission = admitExport(gate, destination, now)
      if (admission.kind === 'go') return { kind: 'go', probe: false }
      if (admission.kind === 'wait') return admission
      gate = admission.next
      return { kind: 'go', probe: true }
    },
    async close(destination: string, waitMs: number, now: Date) {
      gate = gateAfter(gate, destination, waitMs, now)
      return new Date(gate.until)
    },
    async open(destination: string) {
      if (gate?.destination === destination) gate = null
    },
  }
}

describe('sendUnderLimit', () => {
  function deps(gate = memoryGate(), now = NOW) {
    const deferred: { until: Date; now: Date }[] = []
    const d: LimitDeps = {
      now: () => now,
      admit: gate.admit,
      close: gate.close,
      open: gate.open,
      defer: async (until, at) => void deferred.push({ until, now: at }),
    }
    return { d, deferred, gate }
  }

  it('sends when no gate holds', async () => {
    const { d, deferred } = deps()
    expect(await sendUnderLimit(HOST, async () => true, d)).toEqual({ kind: 'done', sent: true })
    expect(deferred).toEqual([])
  })

  it('closes the gate on a refusal for the limit and defers the export, without throwing', async () => {
    const { d, deferred, gate } = deps()
    const result = await sendUnderLimit(
      HOST,
      async () => {
        throw new TraceRateLimited(429, 30_000)
      },
      d,
    )
    expect(result).toEqual({ kind: 'deferred', until: at(30_000) })
    expect(deferred).toEqual([{ until: at(30_000), now: NOW }])
    expect(gate.get()?.until).toBe(at(30_000).toISOString())
  })

  it('defers without sending while the gate holds', async () => {
    const gate = memoryGate()
    await gate.close(HOST, 30_000, NOW)
    const { d, deferred } = deps(gate, at(10_000))
    let called = false
    const result = await sendUnderLimit(HOST, async () => (called = true), d)
    expect(called).toBe(false)
    expect(result).toEqual({ kind: 'deferred', until: at(30_000) })
    expect(deferred).toHaveLength(1)
  })

  it('opens the gate when the probe is answered', async () => {
    const gate = memoryGate()
    await gate.close(HOST, 30_000, NOW)
    const { d } = deps(gate, at(30_000))
    await sendUnderLimit(HOST, async () => true, d)
    expect(gate.get()).toBeNull()
  })

  it('closes the gate on a 429 of another LoopTrace route the job calls, such as an annotation', async () => {
    const { d, deferred, gate } = deps()
    const result = await sendUnderLimit(
      HOST,
      async () => {
        throw new LoopTraceRateLimited('the annotation endpoint answered 429', 20_000)
      },
      d,
    )
    expect(result).toEqual({ kind: 'deferred', until: at(20_000) })
    expect(deferred).toEqual([{ until: at(20_000), now: NOW }])
    expect(gate.get()?.until).toBe(at(20_000).toISOString())
  })

  it('never closes the gate for longer than MAX_WAIT_MS', async () => {
    const { d } = deps()
    const result = await sendUnderLimit(
      HOST,
      async () => {
        throw new LoopTraceRateLimited('the annotation endpoint answered 429', 10 * MAX_WAIT_MS)
      },
      d,
    )
    expect(result).toEqual({ kind: 'deferred', until: at(MAX_WAIT_MS) })
  })

  it('passes any other failure to the queue', async () => {
    const { d, deferred } = deps()
    await expect(
      sendUnderLimit(
        HOST,
        async () => {
          throw new Error('the trace endpoint answered 500')
        },
        d,
      ),
    ).rejects.toThrow('500')
    expect(deferred).toEqual([])
  })

  it('sends with no limit at all when there is no destination', async () => {
    const { d } = deps()
    expect(await sendUnderLimit(undefined, async () => false, d)).toEqual({
      kind: 'done',
      sent: false,
    })
  })
})

describe('a queue of exports under a one-minute limit', () => {
  it('drains 100 exports under a one-minute limit, at most one request a second', async () => {
    const LIMIT_MS = 60_000
    // A seeded generator, so the spread of the waits is the same every run.
    let seed = 1906
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647

    type Job = { id: number; availableAt: number; attempts: number; spent: number }
    const queue: Job[] = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      availableAt: NOW.getTime(),
      attempts: 0,
      spent: 0,
    }))
    let clock = NOW.getTime()
    const gate = memoryGate()
    const requests: { at: number; status: number }[] = []
    const sent = new Set<number>()
    const failed: number[] = []

    // The fake LoopTrace: 429 with Retry-After for its first minute, then it takes everything. A request takes 50 ms.
    const post = async (id: number) => {
      const status = clock - NOW.getTime() < LIMIT_MS ? 429 : 200
      requests.push({ at: clock, status })
      clock += 50
      if (status === 429) throw new TraceRateLimited(429, 30_000)
      sent.add(id)
      return true
    }

    // One worker, as the factory runs them: the earliest available job, one at a time.
    while (queue.length > 0) {
      queue.sort((a, b) => a.availableAt - b.availableAt || a.id - b.id)
      const job = queue.shift()!
      clock = Math.max(clock + 10, job.availableAt)
      job.attempts++
      try {
        await sendUnderLimit(HOST, () => post(job.id), {
          now: () => new Date(clock),
          admit: gate.admit,
          close: gate.close,
          open: gate.open,
          async defer(until, now) {
            const delay = deferSeconds(until, now, Math.floor(random() * WAIT_SPREAD_MS))
            queue.push({
              id: job.id,
              availableAt: now.getTime() + delay * 1000,
              attempts: 0,
              spent: job.spent + job.attempts - 1,
            })
          },
        })
      } catch {
        if (job.spent + job.attempts >= EXPORT_MAX_ATTEMPTS) failed.push(job.id)
        else queue.push({ ...job, availableAt: clock + 1_000 })
      }
    }

    expect(failed).toEqual([])
    expect(sent.size).toBe(100)
    const firstRefusal = requests.find((r) => r.status === 429)!.at
    const duringLimit = requests.filter(
      (r) => r.at >= firstRefusal && r.at < NOW.getTime() + LIMIT_MS,
    )
    expect(duringLimit.length).toBeGreaterThan(0)
    for (const r of duringLimit) {
      const inSecond = duringLimit.filter((o) => o.at >= r.at && o.at < r.at + 1_000)
      expect(inSecond).toHaveLength(1)
    }
  })
})
