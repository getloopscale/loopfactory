import { describe, expect, it } from 'vitest'

import type { Database } from '../db'
import type { HarnessResult, ModelUsage } from './harness'
import {
  ownModelUsage,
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

/** A database whose session total is `total` and whose earlier passes of the session are `rows`. */
function sessionDb(
  total: string,
  rows: { costUsd: number | null; modelUsage: ModelUsage[] | null }[],
) {
  return {
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: async () => ('total' in fields ? [{ total }] : rows),
      }),
    }),
  } as unknown as Database
}

describe('what each model took in a resumed pass (#2017)', () => {
  const opus = (costUsd: number, tokensIn: number, tokensOut: number): ModelUsage => ({
    model: 'claude-opus-5-5',
    costUsd,
    tokensIn,
    tokensOut,
  })
  const haiku = (costUsd: number, tokensIn: number, tokensOut: number): ModelUsage => ({
    model: 'claude-haiku-4-5',
    costUsd,
    tokensIn,
    tokensOut,
  })

  it('is the running totals as reported on a session with no earlier pass', async () => {
    const reported = [haiku(0.1, 45, 10), opus(1.2, 420, 50)]
    const own = await passCostOf(
      sessionDb('0', []),
      'claude-code',
      result({ costUsd: 1.3, modelUsage: reported, model: 'claude-opus-5-5' }),
    )
    expect(own).toMatchObject({ costUsd: 1.3, model: 'claude-opus-5-5', modelUsage: reported })
  })

  it('takes away what earlier passes took, and never claims a model only they ran', async () => {
    // The first pass ran opus alone; the second ran haiku and a little more opus.
    const first = [opus(2, 1000, 100)]
    const reported = [haiku(0.9, 300, 30), opus(2.4, 1200, 140)]
    const own = await passCostOf(
      sessionDb('2', [{ costUsd: 2, modelUsage: first }]),
      'claude-code',
      result({ costUsd: 3.3, modelUsage: reported, model: 'claude-opus-5-5' }),
    )
    expect(own.costUsd).toBeCloseTo(1.3, 9)
    expect(own.model).toBe('claude-haiku-4-5')
    expect(own.modelUsage).toHaveLength(2)
    expect(own.modelUsage![0]).toMatchObject({ model: 'claude-haiku-4-5', tokensIn: 300 })
    expect(own.modelUsage![0]!.costUsd).toBeCloseTo(0.9, 9)
    expect(own.modelUsage![1]).toMatchObject({ model: 'claude-opus-5-5', tokensIn: 200 })
    expect(own.modelUsage![1]!.costUsd).toBeCloseTo(0.4, 9)

    // A third pass that ran only haiku: opus is not this pass's, though the totals still name it.
    const third = await passCostOf(
      sessionDb('3.3', [
        { costUsd: 2, modelUsage: first },
        { costUsd: 1.3, modelUsage: own.modelUsage! },
      ]),
      'claude-code',
      result({
        costUsd: 3.5,
        modelUsage: [haiku(1.1, 350, 40), opus(2.4, 1200, 140)],
        model: 'claude-opus-5-5',
      }),
    )
    expect(third.model).toBe('claude-haiku-4-5')
    expect(third.modelUsage?.map((m) => m.model)).toEqual(['claude-haiku-4-5'])
    expect(third.modelUsage![0]!.costUsd).toBeCloseTo(0.2, 9)
  })

  it('drops the breakdown and names no model when an earlier pass kept none', async () => {
    const own = await passCostOf(
      sessionDb('2', [{ costUsd: 2, modelUsage: null }]),
      'claude-code',
      result({
        costUsd: 3.3,
        modelUsage: [haiku(0.9, 300, 30), opus(2.4, 1200, 140)],
        model: 'claude-opus-5-5',
      }),
    )
    expect(own.costUsd).toBeCloseTo(1.3, 9)
    expect(own.model).toBeNull()
    expect(own).not.toHaveProperty('modelUsage')
  })

  it('keeps the one model of a session that ran one, as before, when the split is unknown', async () => {
    const own = await passCostOf(
      sessionDb('2', [{ costUsd: 2, modelUsage: null }]),
      'claude-code',
      result({ costUsd: 3, modelUsage: [opus(3, 10, 1)], model: 'claude-opus-5-5' }),
    )
    expect(own.model).toBe('claude-opus-5-5')
    expect(own).not.toHaveProperty('modelUsage')
  })

  it('refuses a split that does not hold together', () => {
    const reported = [haiku(0.9, 300, 30), opus(2.4, 1200, 140)]
    // An earlier pass names a model the totals do not.
    expect(ownModelUsage(reported, [[{ model: 'other', costUsd: 1 }]], 2.3)).toBeUndefined()
    // A count would go below zero.
    expect(ownModelUsage(reported, [[opus(3, 100, 10)]], 0.3)).toBeUndefined()
    // The shares do not add up to the pass's own cost.
    expect(ownModelUsage(reported, [[opus(2, 1000, 100)]], 2)).toBeUndefined()
    // Nothing is known of the earlier passes.
    expect(ownModelUsage(reported, undefined, 1.3)).toBeUndefined()
  })

  it('leaves out a count an earlier pass did not report, rather than guessing it', () => {
    const own = ownModelUsage([opus(3, 1200, 140)], [[{ model: 'claude-opus-5-5', costUsd: 2 }]], 1)
    expect(own).toEqual([{ model: 'claude-opus-5-5', costUsd: 1 }])
  })
})
