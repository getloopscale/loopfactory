import { describe, expect, it } from 'vitest'

import type { Database } from '../db'
import type { HarnessResult } from './harness'
import {
  ownPassCost,
  passCostOf,
  reportsSessionTotal,
  sessionCostBefore,
  withOwnCost,
} from './session-cost'

/** A database whose one select answers the session's earlier total, counting the queries it was asked. */
function totalDb(total: string | null) {
  const asked = { queries: 0 }
  const db = {
    select: () => ({
      from: () => ({
        where: async () => {
          asked.queries += 1
          return [{ total }]
        },
      }),
    }),
  } as unknown as Database
  return { db, asked }
}

const result = (extra: Partial<HarnessResult> = {}): HarnessResult => ({
  ok: true,
  summary: 'done',
  costUsd: 0.00798184,
  sessionId: 's1',
  ...extra,
})

describe('the cost of a pass on a session that reports its running total (#1783)', () => {
  it('is said only of Claude Code', () => {
    expect(reportsSessionTotal('claude-code')).toBe(true)
    expect(reportsSessionTotal('codex')).toBe(false)
    expect(reportsSessionTotal('loopcode')).toBe(false)
  })

  it('subtracts what the session cost before, as in the repro', () => {
    expect(ownPassCost('claude-code', 0.00748431, 0)).toBe(0.00748431)
    expect(ownPassCost('claude-code', 0.00798184, 0.00748431)).toBeCloseTo(0.0004975, 7)
    expect(ownPassCost('claude-code', 0.00847907, 0.00798184)).toBeCloseTo(0.0004972, 7)
  })

  it('never goes below zero, and leaves an unknown cost unknown', () => {
    expect(ownPassCost('claude-code', 1, 1.5)).toBe(0)
    expect(ownPassCost('claude-code', undefined, 1)).toBeUndefined()
  })

  it('leaves the cost of another harness as it reported it', () => {
    expect(ownPassCost('codex', 1, 0.4)).toBe(1)
    expect(ownPassCost('loopcode', undefined, 0.4)).toBeUndefined()
  })
})

describe('the session cost before a pass', () => {
  it('reads the sum of the passes recorded on the session', async () => {
    const { db } = totalDb('0.00748431')
    expect(await sessionCostBefore(db, { harness: 'claude-code', sessionId: 's1' })).toBe(
      0.00748431,
    )
  })

  it('is zero for a session with no recorded pass', async () => {
    const { db } = totalDb(null)
    expect(await sessionCostBefore(db, { harness: 'claude-code', sessionId: 's1' })).toBe(0)
  })

  it('reads nothing for another harness or a pass with no session', async () => {
    const { db, asked } = totalDb('3')
    expect(await sessionCostBefore(db, { harness: 'codex', sessionId: 's1' })).toBe(0)
    expect(await sessionCostBefore(db, { harness: 'claude-code', sessionId: null })).toBe(0)
    expect(asked.queries).toBe(0)
  })
})

describe('booking a pass at its own cost', () => {
  it('turns a resumed Claude Code result into what the pass cost', async () => {
    const { db } = totalDb('2.8169')
    const own = await passCostOf(db, 'claude-code', result({ costUsd: 3.091 }), 3184)
    expect(own.costUsd).toBeCloseTo(0.2741, 4)
    expect(own.summary).toBe('done')
  })

  it('keeps a result it has nothing to subtract from', async () => {
    const { db, asked } = totalDb('2')
    const codex = result({ costUsd: 1 })
    expect(await passCostOf(db, 'codex', codex)).toBe(codex)
    const noCost = result({ costUsd: undefined })
    expect(await passCostOf(db, 'claude-code', noCost)).toBe(noCost)
    const noSession = result({ sessionId: undefined })
    expect(await passCostOf(db, 'claude-code', noSession)).toBe(noSession)
    expect(asked.queries).toBe(0)
  })

  it('corrects the values of an agent_run row the same way', async () => {
    const { db } = totalDb('0.5')
    const values = { harness: 'claude-code', sessionId: 's1', taskId: null, costUsd: 0.75 }
    expect(await withOwnCost(db, values)).toEqual({ ...values, costUsd: 0.25 })
    const unknown = { ...values, costUsd: null }
    expect(await withOwnCost(db, unknown)).toBe(unknown)
  })
})
