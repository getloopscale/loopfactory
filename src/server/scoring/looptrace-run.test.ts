import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  LoopTraceRateLimited,
  LoopTraceUnreached,
  type LoopTraceJudges,
  type RunAnswer,
  type RunJob,
} from '../trace/evaluators'
import { traceIdOf } from '../trace/spans'

import { calibrationPeriod, PERIOD_MS } from './looptrace-calibration'
import { RUN_BATCH, runNativeOnce, type NativeRun, type NativeRunStore } from './looptrace-run'
import { failed, scorerOf, type Scorer } from './scorers'

const NOW = new Date('2026-12-29T14:00:00Z')
const judge = { judgeModel: 'decisions/judge', fingerprint: 'f1f2f3f4f5f6f7f8' }
const EVALUATOR = { id: 'ev-native', name: 'efficiency_native_594ebba4' }
const efficiency = scorerOf('efficiency')!
const compliance = scorerOf('task_compliance')!

type Pass = { runId: number; role: string; at: Date; truth: Partial<Record<string, string>> }

/**
 * The store as the database answers it: `truthPasses` filters the passes as `dbNativeRunStore` does, so a test can
 * hold the run's trace ids against the passes it seeded.
 */
class MemoryStore implements NativeRunStore {
  runs = new Map<string, NativeRun>()
  constructor(public passes: Pass[]) {}
  async truthPasses(scorer: Scorer, period: { from: Date; to: Date }) {
    const pairable = scorer.labels.filter((l) => l.judged).map((l) => l.value)
    return this.passes
      .filter(
        (p) =>
          (scorer.roles as readonly string[]).includes(p.role) &&
          p.at >= period.from &&
          p.at <= period.to &&
          pairable.includes(p.truth[scorer.key] ?? ''),
      )
      .map((p) => p.runId)
      .sort((a, b) => a - b)
  }
  async get(name: string) {
    return this.runs.get(name)
  }
  async claim(run: NativeRun) {
    if (this.runs.has(run.evaluatorName)) return false
    this.runs.set(run.evaluatorName, run)
    return true
  }
  async update(name: string, patch: Partial<NativeRun>) {
    this.runs.set(name, { ...this.runs.get(name)!, ...patch })
  }
}

type Call = { evaluatorId: string; traceIds: readonly string[] }

function looptrace(answer: (call: Call, n: number) => Promise<RunAnswer> | RunAnswer = okRun) {
  const calls: Call[] = []
  const jobs: string[] = []
  let job: RunJob = { id: 'job-1', status: 'running' }
  const judges: LoopTraceJudges = {
    destination: 'looptrace.test:4320',
    evaluations: async () => {
      throw new Error('not used')
    },
    evaluator: async () => {
      throw new Error('not used')
    },
    nativeEvaluator: async () => {
      throw new Error('not used')
    },
    listEvaluators: async () => {
      throw new Error('not used')
    },
    stopAutoRun: async () => {
      throw new Error('not used')
    },
    calibrate: async () => {
      throw new Error('not used')
    },
    scores: async () => {
      throw new Error('not used')
    },
    run: async (evaluatorId, traceIds) => {
      const call = { evaluatorId, traceIds: [...traceIds] }
      calls.push(call)
      return answer(call, calls.length)
    },
    runJob: async (id) => {
      jobs.push(id)
      return job
    },
  }
  return { judges, calls, jobs, setJob: (next: RunJob) => (job = next) }
}

function okRun(call: Call): RunAnswer {
  return {
    evaluator: EVALUATOR.name,
    total: call.traceIds.length,
    written: call.traceIds.length,
    skipped: 0,
    truncated: false,
  }
}

const day = 86_400_000
const ago = (ms: number) => new Date(NOW.getTime() - ms)

/** Passes of every role, with and without a truth, inside and outside the period. */
const seeded = (): Pass[] => [
  { runId: 1, role: 'builder', at: ago(PERIOD_MS + day), truth: { efficiency: 'efficient' } },
  { runId: 2, role: 'builder', at: ago(5 * day), truth: { efficiency: 'efficient' } },
  { runId: 3, role: 'merger', at: ago(4 * day), truth: { efficiency: 'severely_wasteful' } },
  { runId: 4, role: 'reviewer', at: ago(4 * day), truth: { efficiency: 'efficient' } },
  { runId: 5, role: 'builder', at: ago(3 * day), truth: {} },
  { runId: 6, role: 'builder', at: ago(2 * day), truth: { efficiency: 'unsettled' } },
  { runId: 7, role: 'builder', at: ago(day), truth: { task_compliance: 'fully_compliant' } },
  { runId: 8, role: 'merger', at: ago(day), truth: { task_compliance: 'fully_compliant' } },
  { runId: 9, role: 'builder', at: ago(day), truth: { efficiency: 'insufficient_evidence' } },
]

const labelOf = (scorer: Scorer, which: 'pass' | 'fail') =>
  scorer.labels.find((l) => l.judged && (which === 'fail') === failed(l))!.value

describe('a native evaluator runs once over the passes that already have a truth (#1754)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('runs a new native evaluator once over the passes with a truth label of its roles', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new MemoryStore(seeded())
    const lt = looptrace()
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)

    // Builder and merger passes of the period with a truth the calibration pairs: not the older one, the
    // reviewer's, the one with no truth, the unsettled or cannot-tell ones, nor the other scorer's.
    expect(lt.calls).toEqual([
      { evaluatorId: EVALUATOR.id, traceIds: [traceIdOf(2), traceIdOf(3)] },
    ])
    const run = store.runs.get(EVALUATOR.name)!
    expect(run).toMatchObject({
      state: 'ran',
      asked: 2,
      total: 2,
      written: 2,
      throughRunId: 3,
      scorer: 'efficiency',
      ...judge,
    })
    expect({ from: run.fromAt, to: run.toAt }).toEqual(calibrationPeriod(NOW))

    // The next pass of the cron, and one after a restart, ask nothing.
    await runNativeOnce(
      { store, looptrace: lt.judges, now: new Date(NOW.getTime() + 3_600_000) },
      efficiency,
      judge,
      EVALUATOR,
    )
    expect(lt.calls).toHaveLength(1)
  })

  it('runs task_compliance over builder passes only', async () => {
    const store = new MemoryStore(seeded())
    const lt = looptrace()
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, compliance, judge, {
      id: 'ev-c',
      name: 'task_compliance_native_7de889ed',
    })
    expect(lt.calls.map((c) => c.traceIds)).toEqual([[traceIdOf(7)]])
  })

  it('asks nothing on the next pass once a run was asked, even when its answer was lost', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new MemoryStore(seeded())
    store.passes[1]!.truth.efficiency = labelOf(efficiency, 'pass')
    const lt = looptrace(() => {
      throw new LoopTraceUnreached('the run of ev-native: The operation was aborted due to timeout')
    })
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)
    expect(store.runs.get(EVALUATOR.name)).toMatchObject({ state: 'asked', retryAt: null })
    const later = new Date(NOW.getTime() + 10 * 3_600_000)
    await runNativeOnce({ store, looptrace: lt.judges, now: later }, efficiency, judge, EVALUATOR)
    expect(lt.calls).toHaveLength(1)
  })

  it('sends at most RUN_BATCH trace ids per call', async () => {
    const pass = labelOf(efficiency, 'pass')!
    const passes: Pass[] = Array.from({ length: 513 }, (_, i) => ({
      runId: 1000 + i,
      role: i < 456 ? 'builder' : 'merger',
      at: ago(day),
      truth: { efficiency: pass },
    }))
    const store = new MemoryStore(passes)
    const lt = looptrace()
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)
    expect(RUN_BATCH).toBe(500)
    expect(lt.calls.map((c) => c.traceIds.length)).toEqual([500, 13])
    expect(lt.calls.flatMap((c) => c.traceIds)).toEqual(passes.map((p) => traceIdOf(p.runId)))
    expect(store.runs.get(EVALUATOR.name)).toMatchObject({ state: 'ran', asked: 513, total: 513 })
  })

  it('a 429 leaves the run to be asked again after Retry-After without failing the pass', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const pass = labelOf(efficiency, 'pass')!
    const passes: Pass[] = Array.from({ length: 503 }, (_, i) => ({
      runId: i + 1,
      role: 'builder',
      at: ago(day),
      truth: { efficiency: pass },
    }))
    const store = new MemoryStore(passes)
    let limited = true
    const lt = looptrace((call, n) => {
      if (n === 2 && limited) {
        throw new LoopTraceRateLimited('the run of ev-native: LoopTrace answered 429', 120_000)
      }
      return okRun(call)
    })
    // The first batch runs, the second is refused for the rate limit: no throw.
    await expect(
      runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR),
    ).resolves.toBeUndefined()
    expect(store.runs.get(EVALUATOR.name)).toMatchObject({
      state: 'deferred',
      throughRunId: 500,
      asked: 500,
      retryAt: new Date(NOW.getTime() + 120_000),
    })

    // Before Retry-After nothing is asked.
    await runNativeOnce(
      { store, looptrace: lt.judges, now: new Date(NOW.getTime() + 60_000) },
      efficiency,
      judge,
      EVALUATOR,
    )
    expect(lt.calls).toHaveLength(2)

    // After it, the run goes on from the last pass sent.
    limited = false
    await runNativeOnce(
      { store, looptrace: lt.judges, now: new Date(NOW.getTime() + 120_000) },
      efficiency,
      judge,
      EVALUATOR,
    )
    expect(lt.calls).toHaveLength(3)
    expect(lt.calls[2]!.traceIds).toEqual([501, 502, 503].map(traceIdOf))
    expect(store.runs.get(EVALUATOR.name)).toMatchObject({ state: 'ran', asked: 503, total: 503 })
  })

  it('defers an hour on an error LoopTrace answered', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new MemoryStore(seeded())
    store.passes[1]!.truth.efficiency = labelOf(efficiency, 'pass')
    const lt = looptrace(() => {
      throw new LoopTraceUnreached('the run of ev-native: LoopTrace answered 503', 503)
    })
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)
    expect(store.runs.get(EVALUATOR.name)).toMatchObject({
      state: 'deferred',
      retryAt: new Date(NOW.getTime() + 3_600_000),
    })
  })

  it('polls the job of a run LoopTrace answers with one, and records what it ran over', async () => {
    const store = new MemoryStore(seeded())
    store.passes[1]!.truth.efficiency = labelOf(efficiency, 'pass')
    const lt = looptrace(() => ({ id: 'job-1', status: 'queued' }))
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)
    expect(store.runs.get(EVALUATOR.name)).toMatchObject({ state: 'running', jobId: 'job-1' })

    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)
    expect(lt.jobs).toEqual(['job-1'])
    expect(store.runs.get(EVALUATOR.name)!.state).toBe('running')

    lt.setJob({
      id: 'job-1',
      status: 'completed',
      result: { evaluator: EVALUATOR.name, total: 1, written: 1, skipped: 0, truncated: false },
    })
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)
    expect(store.runs.get(EVALUATOR.name)).toMatchObject({ state: 'ran', total: 1, written: 1 })
    expect(lt.calls).toHaveLength(1)
  })

  it('records the counts of a job LoopTrace finished, which carries them at its top and has no result', async () => {
    const store = new MemoryStore(seeded())
    store.passes[1]!.truth.efficiency = labelOf(efficiency, 'pass')
    const lt = looptrace(() => ({ id: 'job-2', status: 'queued' }))
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)

    lt.setJob({
      id: 'job-2',
      status: 'completed',
      total: 3,
      scored: 2,
      skipped: 1,
      errors: 0,
      truncated: false,
    })
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)

    expect(store.runs.get(EVALUATOR.name)).toMatchObject({
      state: 'ran',
      total: 3,
      written: 2,
      skipped: 1,
      truncated: false,
    })
  })

  it('records why a job LoopTrace failed ended, from its error message', async () => {
    const store = new MemoryStore(seeded())
    store.passes[1]!.truth.efficiency = labelOf(efficiency, 'pass')
    const lt = looptrace(() => ({ id: 'job-3', status: 'queued' }))
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)

    lt.setJob({
      id: 'job-3',
      status: 'failed',
      total: 3,
      scored: 0,
      skipped: 0,
      errors: 3,
      truncated: false,
      errorMessage: 'judge key missing',
    })
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)

    expect(store.runs.get(EVALUATOR.name)).toMatchObject({ state: 'failed' })
    expect(store.runs.get(EVALUATOR.name)!.reason).toContain('judge key missing')
  })

  it('asks no run, and records none, for an evaluator that is not a native one', async () => {
    const store = new MemoryStore(seeded())
    const lt = looptrace()
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, {
      id: 'ev-exported',
      name: 'efficiency_594ebba4',
    })
    expect(lt.calls).toEqual([])
    expect(store.runs.size).toBe(0)
  })

  it('records a run over no pass when none of the period holds a truth', async () => {
    const store = new MemoryStore([])
    const lt = looptrace()
    await runNativeOnce({ store, looptrace: lt.judges, now: NOW }, efficiency, judge, EVALUATOR)
    expect(lt.calls).toEqual([])
    expect(store.runs.get(EVALUATOR.name)).toMatchObject({ state: 'ran', asked: 0 })
  })
})
