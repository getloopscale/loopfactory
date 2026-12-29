import { describe, expect, it, vi } from 'vitest'

vi.mock('../db', () => ({ getDb: vi.fn(), getPool: vi.fn() }))

import { keyOf, ResendBody, resendTrace, type ResendItem, type ResendStore } from './resend'

const DAY = 86_400_000
const period = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-29T00:00:00Z') }

/** A store in memory: `trace_sent` is a set of destination and key, the queue a list of keys in order. */
function memoryStore() {
  const sent = new Set<string>()
  const queued: string[] = []
  const rows: Record<'passes' | 'outcomes' | 'verdicts' | 'truths', ResendItem[]> = {
    passes: [
      { kind: 'pass', runId: 1 },
      { kind: 'pass', runId: 2 },
    ],
    outcomes: [{ kind: 'outcome', runId: 1, label: 'released' }],
    verdicts: [{ kind: 'verdict', runId: 2, verdictId: 7 }],
    truths: [
      {
        kind: 'truth',
        runId: 1,
        scorer: 'efficiency',
        label: 'efficient',
        at: new Date('2026-12-10T00:00:00Z'),
      },
    ],
  }
  const store: ResendStore = {
    passes: async () => rows.passes,
    outcomes: async () => rows.outcomes,
    verdicts: async () => rows.verdicts,
    truths: async () => rows.truths,
    queue: async (destination, items) => {
      let n = 0
      for (const item of items) {
        const claim = `${destination}|${keyOf(item)}`
        if (sent.has(claim)) continue
        sent.add(claim)
        queued.push(keyOf(item))
        n++
      }
      return n
    },
  }
  return { store, queued }
}

describe('resendTrace (#1748)', () => {
  it('queues again on B everything that was sent to A, passes first', async () => {
    const { store, queued } = memoryStore()
    await resendTrace(store, 'looptrace.factory.local', period)
    queued.length = 0

    const counts = await resendTrace(store, 'staging.console.example.com', period)

    expect(counts).toEqual({ passes: 2, outcomes: 1, verdicts: 1, truths: 1 })
    expect(queued).toEqual([
      'trace-1',
      'trace-2',
      'outcome-1-released',
      'verdict-7',
      `truth-1-efficiency-efficient-${new Date('2026-12-10T00:00:00Z').getTime()}`,
    ])
  })

  it('a second run on B queues nothing', async () => {
    const { store, queued } = memoryStore()
    await resendTrace(store, 'staging.console.example.com', period)
    queued.length = 0

    const counts = await resendTrace(store, 'staging.console.example.com', period)

    expect(counts).toEqual({ passes: 0, outcomes: 0, verdicts: 0, truths: 0 })
    expect(queued).toEqual([])
  })
})

describe('ResendBody (#1748)', () => {
  const at = (ms: number) => new Date(Date.parse('2026-12-29T00:00:00Z') - ms).toISOString()
  const to = at(0)

  it('takes a period of at most CANDIDATE_DAYS', () => {
    expect(ResendBody.safeParse({ from: at(30 * DAY), to }).success).toBe(true)
  })

  it('refuses a longer period, one that ends before it starts, and another field', () => {
    expect(ResendBody.safeParse({ from: at(30 * DAY + 1), to }).success).toBe(false)
    expect(ResendBody.safeParse({ from: to, to: at(DAY) }).success).toBe(false)
    expect(ResendBody.safeParse({ from: at(DAY), to, scorer: 'efficiency' }).success).toBe(false)
  })
})
