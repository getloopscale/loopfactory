import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DELETE_SCOPES, startLoopTrace, type RealLoopTrace } from '../../test/real-looptrace'
import type { Baseline, CaseResult } from './compare'
import {
  heldOutChoice,
  looptraceDraw,
  pairedExperiment,
  pairedRefusal,
  type DatasetCase,
} from './looptrace-experiment'

/**
 * The paired comparison of `evals:check` against a real LoopTrace (#1671, criterion 3): the dataset, the runs and the
 * verdict are LoopTrace's own, so the refusal of an inferior candidate is proven where it is decided, not against a
 * stub that answers the verdict it is told to.
 */

const WORKSPACE = 'ws-loopfactory-experiment'
const CASES = 20

const caseOf = (n: number): DatasetCase => ({
  id: `o/app#${n}`,
  repository: 'o/app',
  issueNumber: n,
  title: `Issue ${n}`,
  baseSha: `base${n}`,
  checks: [{ name: 'test', command: 'pnpm test' }],
})

const result = (n: number, passed: boolean): CaseResult => ({
  id: `o/app#${n}`,
  passed,
  reason: passed ? 'approved' : 'the reviewer asked for changes',
  costUsd: 1.5,
  durationMs: 60_000 + n,
  attempts: 1,
  reviewRounds: 1,
  reachedVerdict: true,
})

const numbers = Array.from({ length: CASES }, (_, i) => i + 1)
const fixed = numbers.map(caseOf)
const baseline: Baseline = {
  commit: 'b'.repeat(40),
  ranAt: '2026-12-20T00:00:00.000Z',
  setup: { builder: 'claude-code' },
  results: numbers.map((n) => result(n, true)),
}

let looptrace: RealLoopTrace
let env: Record<string, string>

beforeAll(async () => {
  looptrace = await startLoopTrace({ allowedHosts: ['127.0.0.1'] })
  // Two keys, as the Console issues them (#1925): read and write, and one that only deletes.
  env = {
    FACTORY_TRACE_BASE_URL: looptrace.base,
    FACTORY_TRACE_TOKEN: await looptrace.mintKey(WORKSPACE),
    FACTORY_TRACE_DELETE_TOKEN: await looptrace.mintKey(WORKSPACE, DELETE_SCOPES),
  }
}, 300_000)

afterAll(async () => {
  await looptrace?.stop()
})

describe("evals:check's paired comparison in a real LoopTrace", () => {
  it('refuses a candidate that fails half the cases the baseline passed, with the verdict LoopTrace computed', async () => {
    const record = await pairedExperiment({
      env,
      fixed,
      baseline,
      candidate: '1'.repeat(40),
      run: { results: numbers.map((n) => result(n, n % 2 === 0)) },
    })

    expect(record).toMatchObject({ status: 'reached', unposted: [] })
    if (record.status !== 'reached') throw new Error(record.reason)
    expect(record.passRate).toMatchObject({ n: CASES, verdict: 'inferior' })
    expect(record.passRate.difference).toBeCloseTo(-0.5)
    expect(pairedRefusal(record)).toContain('calls the candidate inferior on the pass rate')
  }, 120_000)

  it('lets through a candidate that passes the cases the baseline passed', async () => {
    const record = await pairedExperiment({
      env,
      fixed,
      baseline,
      candidate: '2'.repeat(40),
      run: { results: numbers.map((n) => result(n, true)) },
    })

    if (record.status !== 'reached') throw new Error(record.reason)
    expect(record.passRate).toMatchObject({ n: CASES, verdict: 'non_inferior' })
    expect(pairedRefusal(record)).toBeUndefined()
  }, 120_000)

  it('records the held-out cases LoopTrace drew by its seed on the run it created for them', async () => {
    const pool = [101, 102, 103, 104, 105, 106].map(caseOf)

    const drawn = await looptraceDraw({
      env,
      fixed,
      pool,
      count: 2,
      seed: 'feed',
      candidate: '3'.repeat(40),
    })

    expect(drawn.status).toBe('reached')
    if (drawn.status !== 'reached') throw new Error(drawn.reason)
    expect(drawn.drawn).toHaveLength(2)
    const choice = heldOutChoice(drawn, pool, 2, 'feed')
    expect(choice.cases).toHaveLength(2)
    expect(choice.seed).toBe(drawn.seed)
    const { rows } = await looptrace.db.query<{ seed: string; count: number; items: string[] }>(
      'select held_out_seed as seed, held_out_count as count, held_out_item_trace_ids as items from experiment_runs where id = $1',
      [drawn.runId],
    )
    expect(rows[0]).toEqual({ seed: drawn.seed, count: 2, items: drawn.drawn.map((d) => d.traceId) })
  }, 120_000)
})
