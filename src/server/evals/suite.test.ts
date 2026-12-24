import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  agentChoices,
  answersBlocked,
  blockedIssues,
  publicSettings,
  resolveAgents,
} from './check-inputs'
import type { Pass } from './check-receipt'
import type { Baseline, CaseResult } from './compare'
import {
  DEFAULT_START_MARGIN_MS,
  E2B_USD_PER_MS,
  agentSetup,
  checkBeforeDeploy,
  baselineResultsFor,
  checkConcurrency,
  parseConcurrency,
  checkFromTestStart,
  checkWithRecord,
  fromTestStart,
  runSuite,
  writeRunOutcome,
  spentOn,
  parseMarginMinutes,
  startMarginFor,
  runSuiteFromTestStart,
  SUITE_TIMEOUT_MS,
} from './suite'

describe('agentSetup', () => {
  it('names each agent with its model and effort, and default where nothing is set', () => {
    const setup = agentSetup({}, 'claude-code', 'codex', (_env, role) =>
      role === 'builder' ? { model: 'opus', effort: 'high' } : {},
    )

    expect(setup).toEqual({
      builder: 'claude-code',
      builderModel: 'opus',
      builderEffort: 'high',
      reviewer: 'codex',
      reviewerModel: 'default',
      reviewerEffort: 'default',
    })
  })
})

describe('agentSetup with a merger apart from the builder', () => {
  it('names the merger with its own model and effort, and adds nothing when there is none', () => {
    const options = (_env: NodeJS.ProcessEnv, role: string) =>
      role === 'merger' ? { model: 'gpt-6.1-terra', effort: 'low' } : {}

    expect(agentSetup({}, 'claude-code', 'codex', options, undefined, 'codex')).toMatchObject({
      merger: 'codex',
      mergerModel: 'gpt-6.1-terra',
      mergerEffort: 'low',
    })
    expect(agentSetup({}, 'claude-code', 'codex', options)).not.toHaveProperty('merger')
  })
})

describe('agentSetup with a lens apart from the reviewer', () => {
  it('names the lens with its own model and effort, and adds nothing when the reviewer runs it (#701)', () => {
    const options = (_env: NodeJS.ProcessEnv, role: string) =>
      role === 'lens' ? { model: 'gpt-6.1-terra', effort: 'low' } : {}
    const args = [{}, 'claude-code', 'claude-code', options, undefined, undefined, undefined] as const

    expect(agentSetup(...args, 'codex')).toMatchObject({
      lens: 'codex',
      lensModel: 'gpt-6.1-terra',
      lensEffort: 'low',
    })
    expect(agentSetup(...args)).not.toHaveProperty('lens')
  })
})

describe('agentSetup with a planner apart from the builder', () => {
  it('names the planner with its own model and effort', () => {
    const setup = agentSetup(
      {},
      'claude-code',
      'codex',
      (_env, role) => (role === 'planner' ? { model: 'gpt-6.1-terra', effort: 'high' } : {}),
      'codex',
    )

    expect(setup).toMatchObject({
      planner: 'codex',
      plannerModel: 'gpt-6.1-terra',
      plannerEffort: 'high',
    })
  })
})

const result = (id: string, costUsd: number, durationMs = 0, passed = true): CaseResult => ({
  id,
  passed,
  reason: passed ? 'approved' : 'checks failed',
  costUsd,
  durationMs,
  attempts: 1,
  reviewRounds: 1,
})

describe('E2B_USD_PER_MS', () => {
  it('prices an hour of the factory sandbox at about 33 cents', () => {
    expect(E2B_USD_PER_MS * 3_600_000).toBeCloseTo(0.3312, 4)
  })
})

describe('spentOn', () => {
  it('adds the agents cost to the sandbox time at its price', () => {
    expect(spentOn([result('a', 1, 10_000), result('b', 0.5, 20_000)], 0.001)).toBeCloseTo(1.5 + 30)
  })
})

describe('runSuite', () => {
  it('runs every case, a few at a time, and answers the results in the order of the cases', async () => {
    let running = 0
    let most = 0
    const ran = await runSuite(
      ['a', 'b', 'c', 'd'],
      async (id) => {
        running++
        most = Math.max(most, running)
        await new Promise((r) => setTimeout(r, id === 'a' ? 20 : 1))
        running--
        return result(id, 0.1)
      },
      { budgetUsd: 10, concurrency: 2, sandboxUsdPerMs: 0 },
    )

    expect(ran.results.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(most).toBe(2)
    expect(ran.skipped).toEqual([])
  })

  it('starts no case once what was spent reaches the budget, and names the ones it left', async () => {
    const ran = await runSuite(['a', 'b', 'c'], async (id) => result(id, 1), {
      budgetUsd: 1,
      concurrency: 1,
      sandboxUsdPerMs: 0,
    })

    expect(ran.results.map((r) => r.id)).toEqual(['a'])
    expect(ran.skipped).toEqual(['b', 'c'])
  })

  it('does not run again a case whose failed check printed a word of an environment error', async () => {
    const calls: string[] = []
    await runSuite(
      ['a'],
      async (id) => {
        calls.push(id)
        return { ...result(id, 0.1), passed: false, reason: 'checks failed: socket reconnects' }
      },
      { budgetUsd: 10, concurrency: 1, sandboxUsdPerMs: 0 },
    )

    expect(calls).toEqual(['a'])
  })

  it('counts what the first, failed run of a case cost against the budget', async () => {
    const ran = await runSuite(
      ['a', 'b'],
      async (id) => ({ ...result(id, 0.6), passed: false, reason: 'ETIMEDOUT', cause: 'environment' as const }),
      { budgetUsd: 1, concurrency: 1, sandboxUsdPerMs: 0 },
    )

    expect(ran.skipped).toEqual(['b'])
  })
})

describe('startMarginFor', () => {
  it('keeps the longest case limit and time to write, so a case started at the cutoff ends in time', () => {
    expect(startMarginFor([90 * 60_000, 150 * 60_000])).toBe(160 * 60_000)
    expect(startMarginFor([])).toBe(DEFAULT_START_MARGIN_MS)
    expect(DEFAULT_START_MARGIN_MS).toBeGreaterThan(90 * 60_000)
  })
})

describe('parseMarginMinutes', () => {
  it('reads minutes and refuses what would switch the time limit off', () => {
    expect(parseMarginMinutes('90')).toBe(90 * 60_000)
    expect(parseMarginMinutes('0')).toBe(0)
    for (const bad of ['abc', '', '-5', 'Infinity']) expect(() => parseMarginMinutes(bad)).toThrow()
  })
})

describe('runSuite time limit', () => {
  const MIN = 60_000
  it('starts no case once the time left is below the margin, and names the ones it left', async () => {
    let clock = 0
    const ran = await runSuite(
      ['a', 'b', 'c'],
      async (id) => {
        clock += 50 * MIN
        return result(id, 0)
      },
      {
        budgetUsd: 10,
        concurrency: 1,
        sandboxUsdPerMs: 0,
        deadlineMs: 120 * MIN,
        startMarginMs: 30 * MIN,
        now: () => clock,
      },
    )

    // a starts at 0, b at 50 (70 left), c at 100 (20 left, below 30)
    expect(ran.results.map((r) => r.id)).toEqual(['a', 'b'])
    expect(ran.skipped).toEqual(['c'])
  })

  it('returns when an in-flight case hangs past the abandon time, naming it and the ones never started', async () => {
    const ran = await runSuite(
      ['a', 'b', 'c'],
      async (id) => (id === 'b' ? new Promise<never>(() => {}) : result(id, 0)),
      {
        budgetUsd: 10,
        concurrency: 1,
        sandboxUsdPerMs: 0,
        abandonAtMs: Date.now() + 30,
      },
    )
    expect(ran.results.map((r) => r.id)).toEqual(['a'])
    expect(ran.skipped).toEqual(['b', 'c'])
  })

  it('aborts the signal of the cases in flight when it gives up on them', async () => {
    let aborted = false
    const ran = await runSuite(
      ['a'],
      (_id, signal) =>
        new Promise<never>(() => {
          signal.addEventListener('abort', () => (aborted = true))
        }),
      { budgetUsd: 10, concurrency: 1, sandboxUsdPerMs: 0, abandonAtMs: Date.now() + 20 },
    )
    expect(aborted).toBe(true)
    expect(ran.skipped).toEqual(['a'])
  })

  it('counts the time the setup took before the first case: a late-starting run starts no case', async () => {
    const MIN = 60_000
    // The test started 4 hours less 20 minutes ago (setup took that long); the margin is 30 minutes.
    const testStartedAt = Date.now() - (SUITE_TIMEOUT_MS - 20 * MIN)
    const started: string[] = []
    const ran = await runSuiteFromTestStart(
      testStartedAt,
      ['a', 'b'],
      async (id) => {
        started.push(id)
        return result(id, 0)
      },
      { budgetUsd: 10, concurrency: 1, sandboxUsdPerMs: 0, startMarginMs: 30 * MIN },
    )
    expect(started).toEqual([])
    expect(ran.skipped).toEqual(['a', 'b'])
  })

  it('returns, naming every case, when the setup that reads the margin hangs past the abandon time', async () => {
    const testStartedAt = Date.now() - (SUITE_TIMEOUT_MS - 5 * 60_000 - 30)
    const ran = await runSuiteFromTestStart(
      testStartedAt,
      ['a', 'b'],
      async (id) => result(id, 0),
      { budgetUsd: 10, concurrency: 1, sandboxUsdPerMs: 0, startMarginMs: () => new Promise<never>(() => {}) },
    )
    expect(ran.results).toEqual([])
    expect(ran.skipped).toEqual(['a', 'b'])
  })

  it('abandons the cases in flight before the test time, counted from the test start', async () => {
    const testStartedAt = Date.now() - (SUITE_TIMEOUT_MS - 5 * 60_000 - 30)
    const ran = await runSuiteFromTestStart(
      testStartedAt,
      ['a'],
      () => new Promise<never>(() => {}),
      { budgetUsd: 10, concurrency: 1, sandboxUsdPerMs: 0, startMarginMs: 0 },
    )
    expect(ran.skipped).toEqual(['a'])
  })

  it('persists the cases left and the baseline refusal when a case hangs', async () => {
    const ids = ['a', 'b', 'c']
    const ran = await runSuite(
      ids,
      async (id) => (id === 'b' ? new Promise<never>(() => {}) : result(id, 0)),
      { budgetUsd: 10, concurrency: 1, sandboxUsdPerMs: 0, abandonAtMs: Date.now() + 30 },
    )
    const path = join(mkdtempSync(join(tmpdir(), 'suite-')), 'run.selected.json')
    writeRunOutcome(path, { startedAt: 't', baseline: true, selected: ids }, ran)
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    expect(saved.selected).toEqual(ids)
    expect(saved.finished).toEqual(['a'])
    expect(saved.skipped).toEqual(['b', 'c'])
    expect(saved.baselineRefused).toContain('baseline.json not written')
    expect(saved.baselineRefused).toContain('b, c')
  })

  it('records no baseline refusal for a run that is not a baseline or left nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'suite-'))
    const full = { results: [result('a', 0)], skipped: [] }
    const base = { startedAt: 't', selected: ['a'] }
    expect(writeRunOutcome(join(dir, '1.json'), { ...base, baseline: true }, full).baselineRefused).toBeUndefined()
    expect(
      writeRunOutcome(join(dir, '2.json'), { ...base, baseline: false }, { results: [], skipped: ['a'] })
        .baselineRefused,
    ).toBeUndefined()
  })

  it('does not run again an environment failure inside the margin', async () => {
    let clock = 0
    const calls: string[] = []
    const ran = await runSuite(
      ['a'],
      async (id) => {
        calls.push(id)
        clock += 100 * MIN
        return { ...result(id, 0), passed: false, reason: 'fetch failed', cause: 'environment' as const }
      },
      {
        budgetUsd: 10,
        concurrency: 1,
        sandboxUsdPerMs: 0,
        deadlineMs: 120 * MIN,
        startMarginMs: 30 * MIN,
        now: () => clock,
      },
    )

    expect(calls).toEqual(['a'])
    expect(ran.results.map((r) => r.id)).toEqual(['a'])
  })

  it('has no time limit without a deadline', async () => {
    const ran = await runSuite(['a', 'b'], async (id) => result(id, 0), {
      budgetUsd: 10,
      concurrency: 1,
      sandboxUsdPerMs: 0,
      now: () => Number.MAX_SAFE_INTEGER,
    })

    expect(ran.skipped).toEqual([])
  })
})

const baseline: Baseline = {
  commit: 'abc1234',
  ranAt: '2026-11-11T20:00:00.000Z',
  setup: { builder: 'claude-code', model: 'opus' },
  results: [result('a', 0.5), result('b', 0.5), result('c', 0.5), result('d', 0.5)],
}

describe('checkBeforeDeploy', () => {
  it('compares the legacy security pin with the effective effort at that ceiling', async () => {
    const repo = 'paulohenriquevn/aifactory-playground'
    const id = repo + '#63'
    const saved: Baseline = JSON.parse(readFileSync('evals/baseline.json', 'utf8'))
    const setup = Object.fromEntries(
      Object.entries(saved.setup)
        .filter(([key]) => key.startsWith(repo + ' '))
        .map(([key, value]) => [
          key.replace(repo, id),
          key.endsWith(' securityEffort') ? 'high' : value,
        ]),
    )
    const input = { quickIds: [id], baseline: saved, changedPaths: [], runQuick: async () => [] }
    expect((await checkBeforeDeploy({ ...input, setup })).ran).toBe(false)
    expect(
      (await checkBeforeDeploy({ ...input, setup: { ...setup, [id + ' securityEffort']: 'low' } }))
        .ran,
    ).toBe(true)
  })
  it.each(['repository', 'case'])(
    'compares only quick cases against a full %s baseline',
    async (scope) => {
      const repo = 'paulohenriquevn/aifactory-playground'
      const id = repo + '#63'
      const other = repo + '#9004'
      const saved: Baseline = JSON.parse(readFileSync('evals/baseline.json', 'utf8'))
      const builder = saved.setup[repo + ' builder']
      expect(builder).toBeTruthy()
      const setup = { [id + ' builder']: builder, [other + ' builder']: builder }
      const previous: Baseline['setup'] =
        scope === 'repository'
          ? { [repo + ' builder']: builder, 'loopscale-evals/framework builder': 'codex' }
          : { ...setup, [repo + '#999 builder']: 'codex' }
      const input = {
        quickIds: [id, other],
        baseline: { ...baseline, setup: previous },
        changedPaths: [],
        runQuick: async () => [],
      }
      expect((await checkBeforeDeploy({ ...input, setup })).ran).toBe(false)
      expect(
        (
          await checkBeforeDeploy({
            ...input,
            setup: { ...setup, [other + ' builder']: 'changed' },
          })
        ).changed,
      ).toEqual([other + ' builder: ' + builder + ' -> changed'])
    },
  )

  it('runs nothing when no file of the agent configuration changed and the setup is the same', async () => {
    let ran = false
    const checked = await checkBeforeDeploy({
      quickIds: ['a', 'b', 'c', 'd'],
      baseline,
      changedPaths: ['src/app/page.tsx'],
      setup: { builder: 'claude-code', model: 'opus' },
      runQuick: async () => {
        ran = true
        return []
      },
    })

    expect(checked).toEqual({ ran: false, ok: true, reasons: [], changed: [], costNotes: [] })
    expect(ran).toBe(false)
  })

  it('names every setting that changed, in the order of their names', async () => {
    const checked = await checkBeforeDeploy({
      quickIds: ['a', 'b', 'c', 'd'],
      baseline: { ...baseline, setup: { reviewer: 'codex', builder: 'claude-code' } },
      changedPaths: [],
      setup: { reviewer: 'claude-code', builder: 'codex' },
      runQuick: async () => baseline.results,
    })

    expect(checked.changed).toEqual([
      'builder: claude-code -> codex',
      'reviewer: codex -> claude-code',
    ])
  })

  it('refuses a partial quick run, naming the cases left, though the ones that ran are as good', async () => {
    const checked = await checkBeforeDeploy({
      quickIds: ['a', 'b', 'c', 'd'],
      baseline,
      changedPaths: ['src/server/factory/review.ts'],
      setup: baseline.setup,
      runQuick: async () => ({ results: [result('a', 0.5), result('c', 0.5), result('d', 0.5)], skipped: ['b'] }),
    })

    expect(checked.ok).toBe(false)
    expect(checked.reasons).toEqual(['the run left 1 quick case(s) unmeasured: b'])
  })

  it('names a case the environment failed as not measured, and does not say the agents did worse', async () => {
    const killed = {
      ...result('b', 0.5),
      passed: false,
      reason:
        '[unavailable] the connection to sandbox x ended before the stream completed: The sandbox was killed or reached its end of life while the request was in flight.',
      cause: 'environment' as const,
    }
    const checked = await checkBeforeDeploy({
      quickIds: ['a', 'b', 'c', 'd'],
      baseline,
      changedPaths: ['src/server/factory/review.ts'],
      setup: baseline.setup,
      runQuick: async () => [result('a', 0.5), killed, result('c', 0.5), result('d', 0.5)],
    })

    expect(checked.ok).toBe(false)
    expect(checked.reasons.join()).toMatch(/the environment failed 1 .*\bb\b/)
    expect(checked.reasons.join()).not.toMatch(/got worse|pass rate fell/)
  })

  it('refuses a run worse than the baseline, with the reason', async () => {
    const checked = await checkBeforeDeploy({
      quickIds: ['a', 'b', 'c', 'd'],
      baseline,
      changedPaths: ['src/server/factory/harness.ts'],
      setup: baseline.setup,
      runQuick: async () => baseline.results.map((r) => result(r.id, 0.5, 0, false)),
    })

    expect(checked).toMatchObject({
      ran: true,
      ok: false,
      reasons: [
        '4 quick case(s) passed in the baseline and failed now: a, b, c, d',
        'the pass rate fell from 100% to 0%',
      ],
      costNotes: ['no case ran to a verdict in both runs, so the cost was not compared'],
    })
  })

  it('passes a run that costs three times the baseline and passes the same cases, and says what the cost did', async () => {
    const checked = await checkBeforeDeploy({
      quickIds: ['a', 'b', 'c', 'd'],
      baseline,
      changedPaths: ['src/server/factory/harness.ts'],
      setup: baseline.setup,
      runQuick: async () => baseline.results.map((r) => ({ ...r, costUsd: r.costUsd * 3 })),
    })

    expect(checked).toMatchObject({ ran: true, ok: true, reasons: [] })
    expect(checked.costNotes).toHaveLength(1)
    expect(checked.costNotes[0]).toMatch(/^the median case cost rose past 2x its baseline/)
  })
})

describe('checkFromTestStart', () => {
  it('fails, naming the read, before the test times out when reading the agent setup hangs', async () => {
    // Abandon time is 30 ms away.
    const testStartedAt = Date.now() - (SUITE_TIMEOUT_MS - 5 * 60_000 - 30)
    let ran = false

    const checking = checkFromTestStart(testStartedAt, {
      quickIds: ['a', 'b', 'c', 'd'],
      baseline,
      changedPaths: ['src/server/factory/harness.ts'],
      readSetup: () => new Promise<never>(() => {}),
      runQuick: async () => {
        ran = true
        return { results: [], skipped: [] }
      },
    })

    await expect(checking).rejects.toThrow(/agent setup/)
    expect(ran).toBe(false)
  })

  it('runs the quick set against the time the test started, setup read included', async () => {
    const testStartedAt = Date.now() - 60_000
    const given: number[] = []

    const checked = await checkFromTestStart(testStartedAt, {
      quickIds: ['a', 'b', 'c', 'd'],
      baseline,
      changedPaths: ['src/server/factory/harness.ts'],
      readSetup: async () => baseline.setup,
      runQuick: async (startedAt) => {
        given.push(startedAt)
        return { results: baseline.results, skipped: [] }
      },
    })

    expect(given).toEqual([testStartedAt])
    expect(checked).toMatchObject({ ran: true, ok: true })
  })
})

describe('fromTestStart', () => {
  it('takes the start before the steps run, so choosing the cases counts against the deadline', async () => {
    let clock = 1_000

    const startedAt = await fromTestStart(
      async (testStartedAt) => {
        clock = 9_000 // choosing the cases took 8 seconds
        return testStartedAt
      },
      () => clock,
    )

    expect(startedAt).toBe(1_000)
  })
})

describe('checkBeforeDeploy with the quick set named', () => {
  const run = (quickIds: string[], results: CaseResult[]) =>
    checkBeforeDeploy({
      baseline,
      changedPaths: ['src/server/factory/review.ts'],
      setup: baseline.setup,
      quickIds,
      runQuick: async () => results,
    })

  it('fails when a quick case fails now on a check that printed "socket" (#904)', async () => {
    const checked = await run(['a', 'b', 'c', 'd'], [
      result('a', 0.5),
      result('b', 0.5),
      result('c', 0.5),
      { ...result('d', 0.5), passed: false, reason: 'checks failed: socket reconnects' },
    ])

    expect(checked.ok).toBe(false)
    expect(checked.reasons.join('\n')).toContain('passed in the baseline and failed now: d')
  })

  it('refuses a quick case the baseline did not pass or does not have', async () => {
    const failing = {
      ...baseline,
      results: [{ ...result('a', 0.5), passed: false }, result('b', 0.5)],
    }
    const checked = await checkBeforeDeploy({
      baseline: failing,
      changedPaths: ['src/server/factory/review.ts'],
      setup: baseline.setup,
      quickIds: ['a', 'b', 'z'],
      runQuick: async () => [result('b', 0.5)],
    })

    expect(checked.ok).toBe(false)
    expect(checked.reasons.join('\n')).toContain('did not pass in the baseline: a, z')
  })
})

describe('checkConcurrency', () => {
  it('runs the whole quick set at once when the slots allow it', () => {
    expect(checkConcurrency({ cases: 5, freeSlots: 10 })).toBe(5)
  })

  it('starts one worker when the free slots are unknown or none', () => {
    expect(checkConcurrency({ cases: 5 })).toBe(1)
    expect(checkConcurrency({ cases: 5, freeSlots: 0 })).toBe(1)
    expect(checkConcurrency({ cases: 5, freeSlots: Number.NaN })).toBe(1)
  })

  it('keeps an explicit override whatever the slots', () => {
    expect(checkConcurrency({ override: '2', cases: 5, freeSlots: 10 })).toBe(2)
  })
})

describe('checkConcurrency with a bad override', () => {
  it.each(['abc', '0', '-1', '1.5'])('refuses "%s" instead of running with NaN', (value) => {
    expect(() => checkConcurrency({ override: value, cases: 5, freeSlots: 10 })).toThrow(
      'EVALS_CONCURRENCY',
    )
  })
})

describe('baselineResultsFor', () => {
  it('has no results when the baseline file does not exist yet, and reads them when it does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'baseline-'))
    expect(baselineResultsFor(join(dir, 'baseline.json'))).toEqual([])
    writeFileSync(join(dir, 'baseline.json'), JSON.stringify(baseline))
    expect(baselineResultsFor(join(dir, 'baseline.json')).map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
    // Recorded before a result kept its timing (#711): it still loads, without one.
    expect(baselineResultsFor(join(dir, 'baseline.json')).every((r) => r.timing === undefined)).toBe(true)
  })
})

describe('parseConcurrency', () => {
  it('reads a whole number and refuses anything else, for the run and baseline modes too', () => {
    expect(parseConcurrency('3')).toBe(3)
    for (const bad of ['abc', '0', '-2', '2.5', ' ']) expect(() => parseConcurrency(bad)).toThrow('EVALS_CONCURRENCY')
  })
})

describe('checkWithRecord', () => {
  const harness = (over: Record<string, unknown> = {}) => {
    const log = { quick: 0, judge: 0, records: [] as Pass[], prints: 0 }
    const input = {
      baseline,
      changedPaths: ['src/server/agents/chat.ts'],
      quickIds: baseline.results.map((r) => r.id),
      quickCases: 1,
      judgeCases: 2,
      readSetup: async () => baseline.setup,
      runQuick: async () => {
        log.quick++
        return { results: baseline.results as CaseResult[], skipped: [] as string[] }
      },
      runJudge: async () => {
        log.judge++
        return [] as string[]
      },
      fingerprint: () => `print-${log.prints++ > 0 && over.moves ? 'moved' : 'one'}`,
      find: (_: string): Pass | undefined => undefined,
      record: (pass: Pass) => log.records.push(pass),
      commit: () => 'abc',
      ...over,
    }
    return { log, input }
  }
  const run = (input: ReturnType<typeof harness>['input']) => checkWithRecord(Date.now(), input)

  it('measures a candidate despite unchanged code and an existing receipt', async () => {
    const { log, input } = harness({
      changedPaths: [],
      candidate: true,
      find: () => ({ fingerprint: 'old' }),
    })
    expect(await run(input)).toMatchObject({ ran: true, recorded: true })
    expect([log.quick, log.judge]).toEqual([1, 1])
  })

  it('refuses a candidate when a quick case has neither a result nor a skip', async () => {
    const { log, input } = harness({
      candidate: true,
      runQuick: async () => ({ results: baseline.results.slice(1), skipped: [] }),
    })
    expect(await run(input)).toMatchObject({ ok: false, recorded: false })
    expect(log.records).toEqual([])
  })

  it('accepts a recorded pass, runs no case and says which', async () => {
    const pass = { fingerprint: 'print-one' } as Pass
    const { log, input } = harness({ find: () => pass })
    const checked = await run(input)
    expect(checked).toMatchObject({ ran: false, ok: true, accepted: 'print-one' })
    expect([log.quick, log.judge]).toEqual([0, 0])
  })

  it('runs the quick set and the judge on a miss and records the pass', async () => {
    const { log, input } = harness()
    const checked = await run(input)
    expect(checked).toMatchObject({ ran: true, ok: true, recorded: true })
    expect([log.quick, log.judge]).toEqual([1, 1])
    expect(log.records).toMatchObject([{ fingerprint: 'print-one', quickCases: 1, judgeCases: 2 }])
  })

  it('fails and records nothing when a judge case fails', async () => {
    const { log, input } = harness({ runJudge: async () => ['a fix under .github/: wrong'] })
    const checked = await run(input)
    expect(checked.ok).toBe(false)
    expect(checked.reasons).toEqual(['the readiness judge: a fix under .github/: wrong'])
    expect(log.records).toEqual([])
  })

  it('records nothing for a quick set that left a case', async () => {
    const { log, input } = harness({
      runQuick: async () => ({ results: baseline.results as CaseResult[], skipped: ['x'] }),
    })
    const checked = await run(input)
    expect(checked.ok).toBe(false)
    expect(log.records).toEqual([])
  })

  it('records nothing when nothing changed, since no case was measured', async () => {
    const { log, input } = harness({ changedPaths: [] })
    const checked = await run(input)
    expect(checked).toMatchObject({ ran: false, recorded: false })
    expect([log.quick, log.judge, log.records.length]).toEqual([0, 0, 0])
  })

  it('re-reads effective settings before recording a candidate', async () => {
    let model = 'before'
    const { input, log } = harness({
      candidate: true,
      readSetup: async () => ({ model }),
      fingerprint: (setup: { model: string }) => setup.model,
      runJudge: async () => {
        model = 'after'
        return []
      },
    })
    expect(await run(input)).toMatchObject({ recorded: false })
    expect(log.records).toEqual([])
  })
  it('records nothing when the inputs changed during the run', async () => {
    const { log, input } = harness({ moves: true })
    const checked = await run(input)
    expect(checked).toMatchObject({ ok: true, recorded: false })
    expect(checked.notRecorded).toMatch(/changed during the run/)
    expect(log.records).toEqual([])
  })

  it('does not fail the check when the record cannot be written', async () => {
    const { input } = harness({
      record: () => {
        throw new Error('read-only')
      },
    })
    const checked = await run(input)
    expect(checked).toMatchObject({ ok: true, recorded: false })
    expect(checked.notRecorded).toMatch(/read-only/)
  })
})

it('refuses a missing quick case even when the runner omitted it from skipped', async () => {
  const checked = await checkBeforeDeploy({
    quickIds: ['a', 'b'],
    baseline,
    setup: baseline.setup,
    changedPaths: ['src/server/factory/review.ts'],
    runQuick: async () => [result('a', 1)],
  })
  expect(checked.ok).toBe(false)
  expect(checked.reasons.join(' ')).toContain('unmeasured: b')
})

vi.mock('../db', () => ({ getDb: () => ({}) }))
vi.mock('../github/app', () => ({ createGithubApp: () => ({}) }))
vi.mock('../factory/sandbox-provider', () => ({ sandboxProviderFromEnv: () => ({}) }))

describe('the host resolution of a candidate\'s agents', () => {
  it.each([
    [{ ANTHROPIC_API_KEY: 'x' }, []],
    [{ FACTORY_HARNESS: 'codex', OPENAI_API_KEY: 'x' }, []],
    [{ ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'y' }, ['reviewer:claude-code']],
    [
      {
        ANTHROPIC_API_KEY: 'x',
        OPENAI_API_KEY: 'y',
        FACTORY_REVIEWER: 'claude-code',
        FACTORY_PLANNER: 'codex',
        FACTORY_SECURITY: 'codex',
        FACTORY_LENS: 'codex',
        FACTORY_MODEL_BUILDER: 'claude-code:opus',
        FACTORY_EFFORT_REVIEWER: 'claude-code:low',
      },
      ['harness:codex'],
    ],
  ] as [NodeJS.ProcessEnv, string[]][])(
    'picks what factoryDeps picks for %j with labels %j',
    async (settings, labels) => {
      const dir = mkdtempSync(join(tmpdir(), 'deps-'))
      const key = join(dir, 'key.pem')
      writeFileSync(key, 'not a key')
      const { factoryDeps } = await import('../factory/deps')
      const factory = factoryDeps({
        ...settings,
        GITHUB_APP_ID: '1',
        GITHUB_APP_PRIVATE_KEY_PATH: key,
        GITHUB_APP_SLUG: 'factory',
        GITHUB_APP_BOT_USER_ID: '2',
      })
      const host = agentChoices(settings)
      const describeAgent = (a: { name: string; model?: string; effort?: string } | undefined | null) =>
        a && { name: a.name, model: a.model, effort: a.effort }
      const pick = async (deps: Pick<typeof factory, 'harness' | 'reviewer' | 'planner' | 'security' | 'lens'>) => {
        const builder = typeof deps.harness === 'function' ? deps.harness(labels) : deps.harness
        const reviewer =
          (typeof deps.reviewer === 'function' ? deps.reviewer(labels, builder.name) : deps.reviewer) ??
          builder
        return {
          builder: describeAgent(builder),
          reviewer: describeAgent(reviewer),
          planner: describeAgent(deps.planner?.(labels, builder.name)),
          security: describeAgent(await deps.security?.(labels)),
          lens: describeAgent(deps.lens?.(reviewer.name)),
        }
      }
      expect(await pick(host)).toEqual(await pick(factory))
    },
  )
})
const readinessCall = vi.hoisted(() => vi.fn())
vi.mock('../scheduler/judge', () => ({
  modelReadinessJudge: () => async (...args: unknown[]) => {
    readinessCall(...args)
    return {
      response: JSON.stringify({
        verdict: 'blocked',
        missing: 'workflow',
        question: '',
        reason: 'workflow',
      }),
    }
  },
}))
it('keeps the evaluation deadline local to the check and calls the one-shot judge with just the message', async () => {
  await answersBlocked(blockedIssues[0], new AbortController().signal)
  expect(readinessCall).toHaveBeenLastCalledWith(expect.any(String))
})
it('returns the actual readiness verdict and missing prerequisite to the live assertions', async () => {
  expect(await answersBlocked(blockedIssues[0])).toMatchObject({
    verdict: 'blocked',
    missing: 'workflow',
  })
})
it('resolves role overrides and tagged models from public settings in the checkout', async () => {
  const settings = publicSettings({
    FACTORY_HARNESS: 'claude-code',
    FACTORY_SECURITY: 'codex',
    FACTORY_MODEL_BUILDER: 'codex:custom',
    EVALUATION_OPENAI_API_KEY: 'secret',
    DATABASE_URL: 'db',
    FACTORY_CODEX_HOME: 'private',
  })
  expect(settings).toEqual({
    FACTORY_HARNESS: 'claude-code',
    FACTORY_SECURITY: 'codex',
    FACTORY_MODEL_BUILDER: 'codex:custom',
    OPENAI_API_KEY: 'placeholder',
  })
  expect((await resolveAgents(settings, ['harness:codex'])).builder).toMatchObject({
    name: 'codex',
    model: 'custom',
  })
})

it('refuses a fallback reviewer or planner when evaluation credentials differ', async () => {
  const { matchedSettings } = await import('./check-inputs')
  const prod = {
    FACTORY_HARNESS: 'claude-code',
    ANTHROPIC_API_KEY: 'prod',
    OPENAI_API_KEY: 'prod-codex',
    EVALUATION_ANTHROPIC_API_KEY: 'eval',
  }
  await expect(matchedSettings(prod, [])).rejects.toThrow(/setup/)
  expect(
    (await matchedSettings({ ...prod, EVALUATION_OPENAI_API_KEY: 'eval-codex' }, [])).setup,
  ).toMatchObject({ builder: 'claude-code', reviewer: 'codex', planner: 'codex' })
})

it('binds the security effort actually exercised to the receipt', async () => {
  const { matchedSettings } = await import('./check-inputs')
  const { selected, setup } = await matchedSettings(
    { ANTHROPIC_API_KEY: 'prod', EVALUATION_ANTHROPIC_API_KEY: 'eval' },
    [],
  )
  expect(selected.security?.effort).toBeTruthy()
  expect(setup.securityEffort).toEqual(selected.security?.effort)
})

it('pins evaluation authentication even on a host with a subscription login', async () => {
  const { matchedSettings } = await import('./check-inputs')
  const plan = await matchedSettings(
    {
      OPENAI_API_KEY: 'production',
      EVALUATION_OPENAI_API_KEY: 'evaluation',
      FACTORY_HARNESS: 'codex',
    },
    [],
  )
  expect(plan.settings.FACTORY_CODEX_AUTH).toBe('api-key')
})

it.each([false, true])(
  'fingerprints the selected reviewer options with explicit reviewer %s',
  async (explicit) => {
    const { matchedSettings } = await import('./check-inputs')
    const { selected, setup } = await matchedSettings(
      {
        FACTORY_HARNESS: 'claude-code',
        FACTORY_CODEX_AUTH: 'api-key',
        ANTHROPIC_API_KEY: 'prod',
        EVALUATION_ANTHROPIC_API_KEY: 'eval',
        FACTORY_MODEL_BUILDER: 'claude-code:opus',
        FACTORY_MODEL_REVIEWER: 'claude-code:sonnet',
        FACTORY_EFFORT_BUILDER: 'claude-code:high',
        FACTORY_EFFORT_REVIEWER: 'claude-code:low',
        ...(explicit ? { FACTORY_REVIEWER: 'claude-code' } : {}),
      },
      [],
    )
    expect(selected.reviewer.model).toBe(explicit ? 'sonnet' : 'opus')
    expect(setup.reviewerModel).toBe(selected.reviewer.model)
    expect(setup.reviewerEffort).toBe(selected.reviewer.effort)
  },
)
it('records that the builder plans even without a separate planner', async () => {
  const { matchedSettings } = await import('./check-inputs')
  const { selected } = await matchedSettings(
    { FACTORY_HARNESS: 'codex', OPENAI_API_KEY: 'prod', EVALUATION_OPENAI_API_KEY: 'eval' },
    [],
  )
  expect(selected.planner).toBeUndefined()
  expect(selected.builder).toMatchObject({ resumable: true })
})

it.each([
  ['auto', 'off'],
  ['off', 'auto'],
  ['', ''],
])('pins proof %s and lens %s in the candidate and receipt', async (proof, lens) => {
  const { matchedSettings, pinnedAgents } = await import('./check-inputs')
  const plan = await matchedSettings(
    {
      ANTHROPIC_API_KEY: 'prod',
      EVALUATION_ANTHROPIC_API_KEY: 'eval',
      FACTORY_TEST_PROOF_MODE: proof,
      FACTORY_LENS_MODE: lens,
    },
    [],
  )
  const modes = {
    testProofMode: proof || 'trial',
    lensMode: lens || 'trial',
  }
  expect(plan.setup).toMatchObject(modes)
  expect(pinnedAgents(plan)).toMatchObject(modes)
})

it.each(['FACTORY_TEST_PROOF_MODE', 'FACTORY_LENS_MODE'])('rejects invalid %s', (key) => {
  expect(() => publicSettings({ [key]: 'invalid' })).toThrow(key)
})

it('keeps the shared one-shot runner options unchanged', async () => {
  const { AgentRunner } = await import('loopzero-agents')
  const { oneShotAssistant } = await import('../factory/assistant')
  const run = vi.spyOn(AgentRunner.prototype, 'run').mockRejectedValue(new Error('stopped'))
  vi.stubEnv('OPENAI_API_KEY', 'test-only')
  try {
    const ask = oneShotAssistant(
      'readiness-judge',
      'openai/gpt-4o',
      { system: 's', tools: {}, asks: {}, knowledge: false },
      0.25,
    )
    await expect(ask('check')).rejects.toThrow('stopped')
    expect(run).toHaveBeenCalledWith('check', { apiKey: 'test-only', budget: 0.25 })
  } finally {
    run.mockRestore()
    vi.unstubAllEnvs()
  }
})
