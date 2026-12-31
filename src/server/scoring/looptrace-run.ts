import {
  isNativeEvaluatorName,
  LoopTraceRateLimited,
  LoopTraceUnreached,
  type JudgeIdentity,
  type LoopTraceJudges,
  type RunAnswer,
  type RunJob,
  type RunResult,
} from '../trace/evaluators'
import { traceIdOf } from '../trace/spans'

import { ASK_EVERY_MS, calibrationPeriod } from './looptrace-calibration'
import type { Scorer } from './scorers'

/**
 * The one run of a native evaluator over the passes that already have a truth (#1754). LoopTrace judges only the spans
 * that arrive after a native evaluator is created (#1744), at the scorer's sample, so its calibration would wait weeks
 * for pairs, and again after every change of its judge, which is a new evaluator. The first time the factory creates
 * one under a name, it asks LoopTrace to run it once over the passes of the calibration period that hold a truth of
 * the scorer, of the roles the scorer judges: the next calibration request then has pairs.
 *
 * Each name is run once: the row is claimed before the first request, so a restart or the next pass never spends the
 * judge again. A 429 defers the run until `Retry-After` and it goes on from the last pass sent; an error LoopTrace
 * answered defers it an hour; a request whose answer was lost is never asked again, since LoopTrace may have judged.
 * Pure of the database: `looptrace-store.ts` gives it a `NativeRunStore`.
 */

/** The most trace ids one run request sends: the batch LoopTrace's `runEvaluatorHandler` takes. */
export const RUN_BATCH = 500

export type RunState = 'asked' | 'running' | 'deferred' | 'ran' | 'failed'

/** A native evaluator's run as the store keeps it, one per evaluator name. */
export type NativeRun = {
  scorer: string
  judgeModel: string
  fingerprint: string
  evaluatorName: string
  evaluatorId: string
  state: RunState
  reason: string
  fromAt: Date
  toAt: Date
  /** The last pass whose trace was sent; null before any. */
  throughRunId: number | null
  /** Trace ids sent so far. */
  asked: number
  jobId: string | null
  total: number | null
  written: number | null
  skipped: number | null
  truncated: boolean | null
  retryAt: Date | null
}

export type NativeRunStore = {
  /**
   * The passes of `period` of the scorer's roles that hold an outcome truth of the scorer the calibration pairs (a
   * pass or a fail), by id, ascending.
   */
  truthPasses(scorer: Scorer, period: { from: Date; to: Date }): Promise<number[]>
  get(evaluatorName: string): Promise<NativeRun | undefined>
  /** Records a new run; false when the name has one already, which is then left as it is. */
  claim(run: NativeRun): Promise<boolean>
  update(evaluatorName: string, patch: Partial<NativeRun>): Promise<void>
}

export type RunDeps = { store: NativeRunStore; looptrace: LoopTraceJudges; now: Date }

/** The statuses of a job that ended without a result. */
const FAILED_JOB = new Set(['failed', 'error', 'cancelled', 'canceled'])
/** The statuses of a job that ended. */
const DONE_JOB = new Set(['completed', 'complete', 'succeeded', 'success', 'done', 'finished'])

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const log = (event: string, run: { scorer: string; evaluatorName: string }, reason: string) =>
  console.error(
    JSON.stringify({
      event,
      scorer: run.scorer,
      evaluator: run.evaluatorName,
      reason: reason.slice(0, 600),
    }),
  )

/** The run's figures with one more result of LoopTrace added. */
const added = (run: NativeRun, result: RunResult) => ({
  total: (run.total ?? 0) + result.total,
  written: (run.written ?? 0) + result.written,
  skipped: (run.skipped ?? 0) + result.skipped,
  truncated: (run.truncated ?? false) || result.truncated,
})

const isResult = (answer: RunAnswer): answer is RunResult => 'evaluator' in answer

/** The counts of a finished job, read from its top as LoopTrace's `EvaluatorRunJob` sends them; none when it sent none. */
function countsOf(job: RunJob): RunResult | undefined {
  if (job.total === undefined || job.scored === undefined) return undefined
  return {
    evaluator: '',
    total: job.total,
    written: job.scored,
    skipped: job.skipped ?? 0,
    truncated: job.truncated ?? false,
  }
}

/**
 * Sends the passes of the run's period after `throughRunId`, `RUN_BATCH` at a time, and records each answer. Ends
 * with the run `ran`, `running` on a job, `deferred` on a 429 or an answered error, or still `asked` when an answer
 * was lost.
 */
async function sendFrom(deps: RunDeps, scorer: Scorer, run: NativeRun): Promise<void> {
  const passes = await deps.store.truthPasses(scorer, { from: run.fromAt, to: run.toAt })
  const after = run.throughRunId
  const rest = after === null ? passes : passes.filter((id) => id > after)
  let current = run
  const save = async (patch: Partial<NativeRun>) => {
    current = { ...current, ...patch }
    await deps.store.update(run.evaluatorName, patch)
  }
  for (let i = 0; i < rest.length; i += RUN_BATCH) {
    const batch = rest.slice(i, i + RUN_BATCH)
    let answer: RunAnswer
    try {
      answer = await deps.looptrace.run(run.evaluatorId, batch.map(traceIdOf))
    } catch (error) {
      if (!(error instanceof LoopTraceUnreached)) throw error
      const reason = message(error).slice(0, 600)
      log('looptrace_run_unreached', run, reason)
      if (error instanceof LoopTraceRateLimited) {
        await save({
          state: 'deferred',
          reason,
          retryAt: new Date(deps.now.getTime() + error.retryAfterMs),
        })
      } else if (error.status !== undefined) {
        // LoopTrace refused before it judged anything: ask again in an hour, as a calibration is.
        await save({
          state: 'deferred',
          reason,
          retryAt: new Date(deps.now.getTime() + ASK_EVERY_MS),
        })
      } else {
        // The answer was lost: LoopTrace may have judged, so the judge is not spent again.
        await save({ state: 'asked', reason })
      }
      return
    }
    const through = { throughRunId: batch[batch.length - 1]!, asked: current.asked + batch.length }
    if (isResult(answer) || answer.result) {
      const result = isResult(answer) ? answer : answer.result!
      await save({ ...through, ...added(current, result), reason: '' })
      continue
    }
    // LoopTrace runs it as a job: the next pass polls it, and sends what is left once it is done.
    await save({ ...through, state: 'running', jobId: answer.id, reason: '' })
    return
  }
  await save({
    state: 'ran',
    jobId: null,
    retryAt: null,
    ...(current.asked === 0 ? { reason: 'no pass of the period holds a truth of the scorer' } : {}),
  })
}

/** Polls the job of a running run, and goes on once it is done. */
async function poll(deps: RunDeps, scorer: Scorer, run: NativeRun): Promise<void> {
  let job
  try {
    job = await deps.looptrace.runJob(run.jobId!)
  } catch (error) {
    if (!(error instanceof LoopTraceUnreached)) throw error
    log('looptrace_run_job_unreached', run, message(error))
    return
  }
  const status = job.status.toLowerCase()
  if (job.result || DONE_JOB.has(status)) {
    const counts = job.result ?? countsOf(job)
    const patch = counts ? added(run, counts) : {}
    await deps.store.update(run.evaluatorName, { ...patch, state: 'asked', jobId: null })
    await sendFrom(deps, scorer, { ...run, ...patch, state: 'asked', jobId: null })
    return
  }
  if (FAILED_JOB.has(status)) {
    await deps.store.update(run.evaluatorName, {
      state: 'failed',
      reason: `LoopTrace's run job ${job.id} ended ${job.status}${job.errorMessage ? `: ${job.errorMessage}` : ''}`,
    })
  }
}

/**
 * Runs a native evaluator once over the passes that already hold a truth of its scorer (#1754): the first time the
 * factory meets its name, then only to go on with a run deferred or a job still running. Never throws for LoopTrace.
 */
export async function runNativeOnce(
  deps: RunDeps,
  scorer: Scorer,
  judge: JudgeIdentity,
  evaluator: { id: string; name: string },
): Promise<void> {
  // Only LoopTrace's own judge is run: an exported evaluator holds the factory's verdicts and judges nothing.
  if (!isNativeEvaluatorName(evaluator.name)) return
  const run = await deps.store.get(evaluator.name)
  if (!run) {
    const period = calibrationPeriod(deps.now)
    const fresh: NativeRun = {
      scorer: scorer.key,
      judgeModel: judge.judgeModel,
      fingerprint: judge.fingerprint,
      evaluatorName: evaluator.name,
      evaluatorId: evaluator.id,
      state: 'asked',
      reason: '',
      fromAt: period.from,
      toAt: period.to,
      throughRunId: null,
      asked: 0,
      jobId: null,
      total: null,
      written: null,
      skipped: null,
      truncated: null,
      retryAt: null,
    }
    if (!(await deps.store.claim(fresh))) return
    await sendFrom(deps, scorer, fresh)
    return
  }
  if (run.state === 'running' && run.jobId) {
    await poll(deps, scorer, run)
    return
  }
  if (run.state === 'deferred' && run.retryAt && run.retryAt <= deps.now) {
    // The evaluator keeps its id under its name; the newest one LoopTrace answered with is used.
    const resumed = { ...run, evaluatorId: evaluator.id, state: 'asked' as const }
    await deps.store.update(run.evaluatorName, { state: 'asked', evaluatorId: evaluator.id })
    await sendFrom(deps, scorer, resumed)
  }
}
