import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { SECURITY_EFFORT_CEILING } from '../../shared/panel'
import { agentConfigurationChanged } from './cases'
import { completePass, RECEIPT_VERSION, type Pass } from './check-receipt'
import {
  compareHeldOut,
  compareWithBaseline,
  failedForEnvironment,
  majorityOutcome,
  QUICK_REPEATS,
  runsNote,
  type CaseRun,
  type HeldOutComparison,
  type RepeatedRuns,
  type AgentSetup,
  type Baseline,
  type CaseResult,
  type MeasuredCase,
} from './compare'
import {
  pairedNotes,
  pairedRefusal,
  pairedUnmeasured,
  underpowered,
  type LooptraceRecord,
} from './looptrace-experiment'

/**
 * What a second of an E2B sandbox of the factory's size costs: 4 vCPUs at US$ 0.000014 and 8 GiB at
 * US$ 0.0000045 each, as https://e2b.dev/pricing listed on 2026-11-11. Per millisecond, about US$ 0.33 an
 * hour. The agents' own cost comes from what each agent reports.
 */
export const E2B_USD_PER_MS = (4 * 0.000014 + 8 * 0.0000045) / 1000

/** The time the suite's test gets (vitest fails it after this), and the default time before it ends when no case starts. */
export const SUITE_TIMEOUT_MS = 4 * 60 * 60_000
/**
 * What the repeats of quick cases may spend, beside the suite's budget and never taken from it (#2055): about two
 * repeats of two quick cases at today's cost. The first pass can spend the whole suite budget, so without a reserve
 * of their own the repeats would never run.
 */
export const DEFAULT_REPEAT_BUDGET_USD = 2
export const DEFAULT_START_MARGIN_MS = 100 * 60_000

/** `EVALS_START_MARGIN_MIN` in milliseconds; a value that is not a number of minutes, or is negative, is an error. */
export function parseMarginMinutes(value: string): number {
  const minutes = Number(value)
  if (value.trim() === '' || !Number.isFinite(minutes) || minutes < 0)
    throw new Error(`EVALS_START_MARGIN_MIN must be a number of minutes, 0 or more; got "${value}"`)
  return minutes * 60_000
}

/**
 * When the suite's limits run out, anchored to the moment the test started (setup included), since that is when
 * vitest starts counting its timeout: no case starts after `deadlineMs - margin`, and the cases in flight are
 * abandoned five minutes before `deadlineMs`.
 */
export function suiteTimes(testStartedAt: number): { deadlineMs: number; abandonAtMs: number } {
  const deadlineMs = testStartedAt + SUITE_TIMEOUT_MS
  return { deadlineMs, abandonAtMs: deadlineMs - 5 * 60_000 }
}

/** What `work` answers, or what `late` answers once `delayMs` passes first. */
async function settleBy<T>(work: Promise<T>, delayMs: number, late: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(late())
      } catch (error) {
        reject(error)
      }
    }, Math.max(0, delayMs))
  })
  try {
    return await Promise.race([work, expired])
  } finally {
    clearTimeout(timer)
  }
}

/** Takes the test's start before any step runs, so choosing and reading the cases counts against its time. */
export function fromTestStart<T>(
  steps: (testStartedAt: number) => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  return steps(now())
}

/** The agent setup, read under the suite's abandon time: a read that hangs fails with its reason. */
async function readSetupInTime(
  testStartedAt: number,
  readSetup: () => Promise<AgentSetup>,
  now: () => number,
): Promise<AgentSetup> {
  const { abandonAtMs } = suiteTimes(testStartedAt)
  return settleBy(readSetup(), abandonAtMs - now(), () => {
    throw new Error(
      `the agent setup was not read before the suite's abandon time (${new Date(abandonAtMs).toISOString()}); no quick case ran`,
    )
  })
}

/**
 * The check mode from the moment its test started: the agent setup is read under the same abandon time the cases
 * get, so a read that hangs fails the test with its reason before vitest's timeout, and the quick set runs against
 * that start.
 */
export async function checkFromTestStart(
  testStartedAt: number,
  input: Omit<Parameters<typeof checkBeforeDeploy>[0], 'setup' | 'runQuick'> & {
    readSetup: () => Promise<AgentSetup>
    runQuick: (testStartedAt: number) => Promise<QuickRun>
    now?: () => number
  },
): Promise<DeployCheck> {
  const { readSetup, runQuick, now = Date.now, ...rest } = input
  const setup = await readSetupInTime(testStartedAt, readSetup, now)
  return checkBeforeDeploy({ ...rest, setup, runQuick: () => runQuick(testStartedAt) })
}

/**
 * `runSuite` with its deadline and abandon time taken from the moment the test started, so the setup before it
 * counts against the time the cases get.
 */
export async function runSuiteFromTestStart(
  testStartedAt: number,
  ids: string[],
  runOne: (id: string, signal: AbortSignal) => Promise<MeasuredCase>,
  options: Omit<Parameters<typeof runSuite>[2], 'deadlineMs' | 'abandonAtMs' | 'startMarginMs'> & {
    /** The margin, or what reads it (the repositories' limits): a read that outlasts the abandon time gives the default. */
    startMarginMs: number | (() => Promise<number>)
  },
) {
  const times = suiteTimes(testStartedAt)
  const { startMarginMs: margin, ...rest } = options
  let startMarginMs = DEFAULT_START_MARGIN_MS
  if (typeof margin === 'number') startMarginMs = margin
  else
    startMarginMs = await settleBy(
      margin().catch(() => DEFAULT_START_MARGIN_MS),
      times.abandonAtMs - (options.now ?? Date.now)(),
      () => DEFAULT_START_MARGIN_MS,
    )
  return runSuite(ids, runOne, { ...rest, ...times, startMarginMs })
}

/** Time kept after the longest case limit for the run to stop its sandbox and write its results. */
const WRITE_SLACK_MS = 10 * 60_000

/**
 * How long before the deadline no case may start: the longest sandbox limit of the repositories in the run (a case
 * never runs longer) plus time to write the results. Without any limit, the default.
 */
export function startMarginFor(sandboxLimitsMs: number[]): number {
  return sandboxLimitsMs.length === 0
    ? DEFAULT_START_MARGIN_MS
    : Math.max(...sandboxLimitsMs) + WRITE_SLACK_MS
}

/**
 * The results `markQuick` reads. With no baseline file yet (the first collection of cases) no case is measured,
 * so none is quick: record the baseline, then collect again.
 */
export function baselineResultsFor(path: string): CaseResult[] {
  if (!existsSync(path)) return []
  return (JSON.parse(readFileSync(path, 'utf8')) as Baseline).results
}

/** `EVALS_CONCURRENCY` as a whole number of at least 1; anything else fails the run at once, never as NaN. */
export function parseConcurrency(value: string): number {
  const given = Number(value)
  if (value.trim() === '' || !Number.isInteger(given) || given < 1)
    throw new Error(`EVALS_CONCURRENCY must be a whole number of at least 1, got "${value}"`)
  return given
}

/**
 * How many cases the check runs at once (#684): `EVALS_CONCURRENCY` when set, else the size of the quick set, no
 * more than the sandbox slots free now. When the provider cannot say how many are free, or none is, one: that case
 * waits for its slot instead of the run assuming capacity.
 */
export function checkConcurrency(input: {
  override?: string
  cases: number
  freeSlots?: number
}): number {
  if (input.override !== undefined && input.override !== '') return parseConcurrency(input.override)
  const free = input.freeSlots
  if (free === undefined || !Number.isFinite(free) || free < 1) return 1
  return Math.max(1, Math.min(input.cases, Math.floor(free)))
}

/** What the cases cost: what the agents reported plus the time their sandboxes ran. */
export function spentOn(results: CaseResult[], sandboxUsdPerMs: number): number {
  return results.reduce(
    (sum, r) => sum + r.costUsd + (r.durationMs + (r.caseJudge?.durationMs ?? 0)) * sandboxUsdPerMs,
    0,
  )
}

/**
 * Runs the cases `concurrency` at a time. A case the environment failed runs once more, and the second result
 * stands; what the first cost still counts against the budget. Before a case starts, what the finished ones cost is added up, and
 * once it reaches `budgetUsd` no other case starts: the ones left are named in `skipped`. A case already
 * running finishes, so the total can pass the budget by what the cases in flight cost.
 * With a `deadlineMs`, no case starts (nor reruns) once less than `startMarginMs` is left before it: the same way,
 * the ones left are named in `skipped`, so the caller can write what finished before its time runs out.
 * A case of `repeat.ids` whose run is a measured failure runs `repeat.times` more once every case has had its first
 * run, under the same deadline and environment retry (#2051). Its result keeps every run (`repeated`) and
 * passes only on the majority of the planned runs; a repeat left unrun or abandoned counts as no pass.
 * The repeats spend a reserve of their own, `repeat.budgetUsd` (default `DEFAULT_REPEAT_BUDGET_USD`), shared by
 * every case and checked before each repeat starts, as the budget is before a case; the first pass and the
 * advisory work never spend it, and the repeats never spend `budgetUsd` (#2055). `spentUsd` is both together.
 */
export async function runSuite(
  ids: string[],
  runOne: (id: string, signal: AbortSignal) => Promise<MeasuredCase>,
  options: {
    budgetUsd: number
    concurrency: number
    sandboxUsdPerMs: number
    deadlineMs?: number
    startMarginMs?: number
    /** When this time comes, stop waiting for the cases in flight: they are named in `skipped` and the run returns. */
    abandonAtMs?: number
    now?: () => number
    /**
     * The quick cases that passed in the baseline, how many more runs a measured failure of one gets, and the
     * reserve the repeats spend, apart from `budgetUsd`.
     */
    repeat?: { ids: string[]; times?: number; budgetUsd?: number }
  },
): Promise<{ results: CaseResult[]; skipped: string[]; spentUsd: number }> {
  const pending = new Map<string, NonNullable<MeasuredCase['advise']>>()
  const done = new Map<string, CaseResult>()
  // Runs the environment failed, whose results were replaced but whose cost was spent.
  const discarded: CaseResult[] = []
  const skipped: string[] = []
  const queue = [...ids]
  const spent = () => spentOn([...done.values(), ...discarded], options.sandboxUsdPerMs)
  // What the repeats cost, environment failures included: spent from their own reserve (#2055).
  const repeatCosts: CaseResult[] = []
  const repeatBudgetUsd = options.repeat?.budgetUsd ?? DEFAULT_REPEAT_BUDGET_USD
  const repeatSpent = () => spentOn(repeatCosts, options.sandboxUsdPerMs)
  const now = options.now ?? Date.now
  const outOfTime = () =>
    options.deadlineMs !== undefined &&
    now() >= options.deadlineMs - (options.startMarginMs ?? DEFAULT_START_MARGIN_MS)
  const inFlight = new Set<string>()
  let abandoned = false
  // Aborted when the run gives up on the cases in flight, so each stops its sandbox and stops costing.
  const controller = new AbortController()
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      if (abandoned) break
      if (spent() >= options.budgetUsd || outOfTime()) {
        skipped.push(id)
        continue
      }
      inFlight.add(id)
      let result = await runOne(id, controller.signal)
      if (failedForEnvironment(result) && !outOfTime() && !abandoned) {
        discarded.push(result)
        result = await runOne(id, controller.signal)
      }
      inFlight.delete(id)
      if (!abandoned) {
        const { advise, ...measured } = result
        done.set(id, measured)
        if (advise) pending.set(id, advise)
      }
    }
  }
  // The repeats of measured failures, each run in order after the first (#2051).
  const times = options.repeat ? Math.max(0, Math.floor(options.repeat.times ?? QUICK_REPEATS)) : 0
  const runs = new Map<string, CaseRun[]>()
  const repeats: string[] = []
  const repeater = async () => {
    for (let id = repeats.shift(); id !== undefined; id = repeats.shift()) {
      if (abandoned || repeatSpent() >= repeatBudgetUsd || outOfTime()) break
      let result = await runOne(id, controller.signal)
      if (failedForEnvironment(result) && !outOfTime() && !abandoned) {
        repeatCosts.push(result)
        result = await runOne(id, controller.signal)
      }
      if (abandoned) break
      // Its cost counts against the repeat reserve; its outcome is kept in the case's runs.
      repeatCosts.push(result)
      runs.get(id)!.push(run(result))
    }
  }
  const workers = Promise.all(
    Array.from({ length: Math.max(1, options.concurrency) }, worker),
  ).then(async () => {
    if (times === 0 || abandoned) return
    const eligible = new Set(options.repeat!.ids)
    for (const [id, result] of done) {
      if (!eligible.has(id) || result.passed || failedForEnvironment(result)) continue
      runs.set(id, [run(result)])
      for (let n = 0; n < times; n++) repeats.push(id)
    }
    await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, repeater))
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  if (options.abandonAtMs === undefined) await workers
  else {
    const giveUp = new Promise<void>((resolve) => {
      timer = setTimeout(
        () => {
          abandoned = true
          controller.abort()
          resolve()
        },
        Math.max(0, options.abandonAtMs! - now()),
      )
    })
    await Promise.race([workers, giveUp])
    clearTimeout(timer)
  }
  for (const [id, kept] of runs) {
    const result = done.get(id)!
    const repeated = { planned: times + 1, runs: kept }
    const majority = majorityOutcome(repeated)
    result.repeated = repeated
    result.passed = majority.passed
    if (majority.passed) result.reason = `passed on repeat, ${runsNote(repeated)}; first run: ${result.reason}`
  }
  // What was not started, and what was abandoned in flight, is left.
  const left = new Set([...skipped, ...queue, ...(abandoned ? inFlight : [])])
  // Required work owns every slot and dollar first. Run optional sandboxes one at a time
  // against the remaining budget, leaving time for readiness and the receipt.
  const cutoff = Math.min(
    options.abandonAtMs ?? Infinity,
    (options.deadlineMs ?? Infinity) - WRITE_SLACK_MS - 5 * 60_000,
  )
  let exhausted = false
  for (const [id, advise] of pending) {
    pending.delete(id)
    const result = done.get(id)!
    const start = now()
    const remaining = options.budgetUsd - spent()
    const affordable = options.sandboxUsdPerMs > 0 ? remaining / options.sandboxUsdPerMs : Infinity
    const limit = Math.floor(Math.min(cutoff - start, affordable, SUITE_TIMEOUT_MS))
    if (left.size || exhausted || !(remaining > 0 && limit > 0)) {
      result.caseJudge = {
        advisory: true,
        verdict: { status: 'unverified', reason: 'No time or budget left for advisory work' },
      }
      continue
    }
    const advisory = new AbortController()
    const verdict = await settleBy(
      Promise.resolve()
        .then(() => advise(advisory.signal, limit))
        .catch(() => ({
          status: 'unverified' as const,
          reason: 'Could not collect the advisory verdict',
        })),
      limit,
      () => {
        exhausted = true
        advisory.abort()
        return { status: 'unverified' as const, reason: 'Advisory time or budget exhausted' }
      },
    )
    const durationMs = Math.max(exhausted ? limit : 0, now() - start)
    result.caseJudge = { advisory: true, verdict, durationMs }
  }
  return {
    spentUsd: spent() + repeatSpent(),
    results: ids.filter((id) => done.has(id)).map((id) => done.get(id)!),
    skipped: ids.filter((id) => left.has(id) && !done.has(id)),
  }
}

/** One run as a repeated case keeps it. */
function run(r: CaseResult): CaseRun {
  return {
    passed: r.passed,
    reason: r.reason,
    costUsd: r.costUsd,
    durationMs: r.durationMs,
    ...(r.cause ? { cause: r.cause } : {}),
  }
}

/** The settings that differ between the baseline's setup and this one, as `key: before -> now`. */
function setupChanges(before: AgentSetup, now: AgentSetup): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(now)])].sort()
  return keys
    .filter((key) => before[key] !== now[key])
    .map((key) => `${key}: ${before[key] ?? '(none)'} -> ${now[key] ?? '(none)'}`)
}

/**
 * Which agents a run gets and the model and effort each is told to use, `default` when nothing is set. A
 * planner apart from the builder is part of the setup, and so is a merger the owner chose apart from the builder; one that is the builder adds nothing.
 * A lens agent of its own (#701) is part of it too; a lens that is the reviewer adds nothing.
 */
export function agentSetup(
  env: NodeJS.ProcessEnv,
  builder: string,
  reviewer: string,
  options: (
    env: NodeJS.ProcessEnv,
    role: 'builder' | 'reviewer' | 'planner' | 'merger' | 'security' | 'lens',
    engine: string,
  ) => { model?: string; effort?: string },
  planner?: string,
  merger?: string,
  /** The security reviewer's agent, whose effort is pinned at the highest its model offers. */
  security?: string,
  /** The lens's agent when it is not the reviewer (`deps.lens`). */
  lens?: string,
): AgentSetup {
  const b = options(env, 'builder', builder)
  const r = options(env, 'reviewer', reviewer)
  const m = merger ? options(env, 'merger', merger) : undefined
  const p = planner ? options(env, 'planner', planner) : undefined
  return {
    builder,
    builderModel: b.model ?? 'default',
    builderEffort: b.effort ?? 'default',
    reviewer,
    reviewerModel: r.model ?? 'default',
    reviewerEffort: r.effort ?? 'default',
    ...(planner && p
      ? { planner, plannerModel: p.model ?? 'default', plannerEffort: p.effort ?? 'default' }
      : {}),
    ...(merger && m
      ? { merger, mergerModel: m.model ?? 'default', mergerEffort: m.effort ?? 'default' }
      : {}),
    ...(security
      ? {
          security,
          securityModel: options(env, 'security', security).model ?? 'default',
          securityEffort: `pinned, at most ${SECURITY_EFFORT_CEILING}`,
        }
      : {}),
    ...(lens
      ? {
          lens,
          lensModel: options(env, 'lens', lens).model ?? 'default',
          lensEffort: options(env, 'lens', lens).effort ?? 'default',
        }
      : {}),
  }
}

export type DeployCheck = {
  ran: boolean
  ok: boolean
  reasons: string[]
  changed: string[]
  /** What the cost did against the baseline (`Comparison.costNotes`). It is printed and never decides `ok`. */
  costNotes: string[]
  /** The held-out cases, apart from the quick ones, when the run drew any (#1658). */
  heldOut?: HeldOutComparison
  /** The check's paired experiment in LoopTrace, or why LoopTrace was not reached (#1668). */
  looptrace?: LooptraceRecord
  /** Set when that comparison cannot show the drop its margin guards against (#1704). It never decides `ok`. */
  underpowered?: string
  /** Every run of the quick cases that were run again after a failure, in order (#2051). */
  repeats?: ({ id: string } & RepeatedRuns)[]
  /** Quick cases whose own history failed with the baseline's setup (`unstableCases`). It never decides `ok`. */
  unstable?: string[]
}

/** The held-out cases a run drew and what they came to; never part of the quick set's results. */
export type HeldOutRun = {
  seed: string
  ids: string[]
  results: CaseResult[]
  /** Drawn ids the suite holds no case for (`heldOutChoice`); any fails the check (#1896). */
  missing?: string[]
}

/** What the quick set came to, with the held-out cases drawn beside it. */
export type QuickRun = { results: CaseResult[]; skipped: string[]; heldOut?: HeldOutRun }

/**
 * The gate before a deploy: when a file that steers the agents changed since the baseline's commit, or the
 * agents or their models are not the baseline's, the quick set runs and is compared with the baseline.
 * Nothing changed, nothing runs.
 */
export async function checkBeforeDeploy(input: {
  candidate?: boolean
  baseline: Baseline
  changedPaths: string[]
  setup: AgentSetup
  runQuick: () => Promise<CaseResult[] | QuickRun>
  /** The quick set's ids. Given, each must have passed in the baseline, and one that fails now fails the gate. */
  quickIds: string[]
  /**
   * Records the run as a paired experiment in LoopTrace and answers its verdict (`pairedExperiment`). Only an
   * `inferior` verdict adds a refusal; LoopTrace not reached adds none (#1668).
   */
  paired?: (run: QuickRun) => Promise<LooptraceRecord>
  /** Quick cases that failed before with the baseline's setup (`unstableCases`): reported, never a refusal. */
  unstable?: string[]
}): Promise<DeployCheck> {
  const changed = [
    ...(input.candidate ? ['repository instructions'] : []),
    ...agentConfigurationChanged(input.changedPaths),
    ...setupChanges(input.baseline.setup, input.setup),
  ]
  const unstable = input.unstable?.length ? { unstable: input.unstable } : {}
  if (changed.length === 0)
    return { ran: false, ok: true, reasons: [], changed, costNotes: [], ...unstable }
  const ran = await input.runQuick()
  const quick: QuickRun = Array.isArray(ran) ? { results: ran, skipped: [] } : ran
  const { results, skipped, heldOut } = quick
  const missing = input.candidate
    ? input.quickIds.filter((id) => !results.some((result) => result.id === id))
    : []
  const fixed = compareWithBaseline(results, input.baseline)
  // The held-out cases are compared apart: a change that passes the quick set and falls on them is refused (#1658).
  const compared = heldOut ? compareHeldOut(fixed, heldOut) : fixed
  // A quick case the run left is not measured, so the gate cannot say it did not regress.
  const unmeasured = `the run left ${skipped.length} quick case(s) unmeasured: ${skipped.join(', ')}`
  // A case the environment failed ("[unavailable]", a killed sandbox) says nothing about the agents, and the
  // quick set is incomplete without it: the gate stops and names the environment, not the agents.
  const environment = results.filter(failedForEnvironment).map((r) => r.id)
  const failed = `the environment failed ${environment.length} quick case(s), which are not measured: ${environment.join(', ')}`
  const earlier = new Map(input.baseline.results.map((r) => [r.id, r]))
  // A quick case that failed or is missing in the baseline cannot tell a regression from it (#684).
  const unproven = input.quickIds.filter((id) => !earlier.get(id)?.passed)
  // The set is small and each case stands for a repository: one that passed in the baseline and fails now is a
  // regression, whatever the rate says. An environment failure is not one. A case run again after its failure
  // (`runSuite`'s `repeat`) counts on the majority of its runs, and the verdict names them (#2051).
  const broken = results
    .filter((r) => !r.passed && !failedForEnvironment(r) && earlier.get(r.id)?.passed)
    .map((r) => (r.repeated ? `${r.id} (${runsNote(r.repeated)})` : r.id))
  const repeats = results.flatMap((r) => (r.repeated ? [{ id: r.id, ...r.repeated }] : []))
  const absent = heldOut?.missing ?? []
  const reasons = [
    ...(missing.length ? [`missing evaluation results: ${missing.join(', ')}`] : []),
    ...(absent.length
      ? [`the held-out draw named ${absent.length} case(s) the suite does not have: ${absent.join(', ')}`]
      : []),
    ...(unproven.length > 0
      ? [`${unproven.length} quick case(s) did not pass in the baseline: ${unproven.join(', ')}`]
      : []),
    ...(broken.length > 0
      ? [`${broken.length} quick case(s) passed in the baseline and failed now: ${broken.join(', ')}`]
      : []),
    ...(skipped.length > 0 ? [unmeasured] : []),
    ...(environment.length > 0 && !compared.reasons.some((r) => r.startsWith('the environment failed'))
      ? [failed]
      : []),
    ...compared.reasons,
  ]
  const looptrace = input.paired ? await pairedOrUnreached(input.paired, quick) : undefined
  const inferior = pairedRefusal(looptrace)
  if (inferior) reasons.push(inferior)
  const power = underpowered(looptrace)
  return {
    ran: true,
    ok: reasons.length === 0,
    reasons,
    changed,
    costNotes: [...compared.costNotes, ...pairedNotes(looptrace)],
    ...(compared.heldOut ? { heldOut: compared.heldOut } : {}),
    ...(looptrace ? { looptrace } : {}),
    ...(power ? { underpowered: power } : {}),
    ...(repeats.length ? { repeats } : {}),
    ...unstable,
  }
}

/** A run record as `.evals/run-*.json` keeps it: the setup it ran with and its results. */
export type RunRecord = { setup: AgentSetup; results: CaseResult[] }

/**
 * The completed run records in `dir` (`.evals/run-<time>.json`), oldest first. A partial or selection file, and a
 * record that cannot be read, is left out; a missing folder has none.
 */
export function readRunRecords(dir: string): RunRecord[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => /^run-.*\.json$/.test(name) && !name.endsWith('.selected.json'))
    .sort()
    .flatMap((name) => {
      try {
        const record = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<RunRecord>
        return record && typeof record.setup === 'object' && Array.isArray(record.results)
          ? [record as RunRecord]
          : []
      } catch {
        return []
      }
    })
}

/** The settings of one repository in a setup, as `currentSetup` names them (`<repository> <key>`). */
function repositorySetup(setup: AgentSetup, repository: string): string {
  const prefix = `${repository} `
  const keys = Object.keys(setup)
    .filter((key) => key.startsWith(prefix))
    .sort()
  return keys.length ? JSON.stringify(keys.map((key) => [key, setup[key]])) : ''
}

/**
 * The quick cases whose own history shows them failing with the baseline's configuration (#2051): a record whose
 * settings for the case's repository are the baseline's and where a run of the case failed for its work (an
 * environment failure says nothing). It is reported beside the verdict and never decides it.
 */
export function unstableCases(ids: string[], baseline: Baseline, history: RunRecord[]): string[] {
  return ids.filter((id) => {
    const repository = id.split('#')[0]
    const wanted = repositorySetup(baseline.setup, repository)
    if (!wanted) return false
    return history.some(
      (record) =>
        repositorySetup(record.setup, repository) === wanted &&
        record.results.some(
          (r) =>
            r.id === id &&
            (r.repeated?.runs ?? [r]).some(
              (one) => !one.passed && !failedForEnvironment({ ...r, ...one, cause: one.cause }),
            ),
        ),
    )
  })
}

/** The paired experiment, or `unreached` with the reason when the call itself threw: it never fails the gate. */
async function pairedOrUnreached(
  paired: (run: QuickRun) => Promise<LooptraceRecord>,
  run: QuickRun,
): Promise<LooptraceRecord> {
  try {
    return await paired(run)
  } catch (error) {
    return { status: 'unreached', reason: error instanceof Error ? error.message : String(error) }
  }
}

export type RunOutcome = {
  startedAt: string
  baseline: boolean
  selected: string[]
  finished: string[]
  skipped: string[]
  /** Set when a baseline run left cases: no baseline.json is written for it. */
  baselineRefused?: string
}

/** Writes a value as the JSON file a run or a baseline is kept in. */
export function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Writes what the run came to (the cases finished and the ones left, and the baseline's refusal when it left any)
 * as soon as `runSuite` returns, before anything that can block, so a cut-off run still says what it lacked.
 */
export function writeRunOutcome(
  path: string,
  run: { startedAt: string; baseline: boolean; selected: string[] },
  ran: { results: CaseResult[]; skipped: string[] },
): RunOutcome {
  const outcome: RunOutcome = {
    ...run,
    finished: ran.results.map((r) => r.id),
    skipped: ran.skipped,
  }
  if (run.baseline && ran.skipped.length > 0)
    outcome.baselineRefused = `baseline.json not written: the run left ${ran.skipped.length} case(s) (${ran.skipped.join(', ')})`
  mkdirSync(dirname(path), { recursive: true })
  writeJson(path, outcome)
  return outcome
}

export type RecordedCheck = DeployCheck & {
  /** The fingerprint of the recorded pass this check accepted, so no case ran. */
  accepted?: string
  /** Whether this run left a record of its own pass, and why not when it did not. */
  recorded?: boolean
  notRecorded?: string
}

/**
 * The check with the record of passes around it. A fingerprint that matches a recorded pass
 * accepts it and runs nothing. Otherwise the check and the readiness judge run, and a pass is recorded only
 * when both completed whole and the fingerprint, taken again, is still the one the run started with.
 * `runJudge` answers the failures of the judge's cases; this is the only place that writes a record.
 * With `requirePairedPower`, a check whose LoopTrace comparison is inconclusive and underpowered is not measured
 * and records no pass, while it still passes (#1704); LoopTrace not reached changes nothing.
 */
export async function checkWithRecord(
  testStartedAt: number,
  input: Omit<Parameters<typeof checkFromTestStart>[1], 'readSetup'> & {
    readSetup: () => Promise<AgentSetup>
    quickCases: number
    judgeCases: number
    runJudge: () => Promise<string[]>
    fingerprint: (setup: AgentSetup) => string
    find: (fingerprint: string) => Pass | undefined
    record: (pass: Pass) => void
    commit: () => string
    /** Set in `FACTORY_EVALUATION_MODE=auto`, where a recorded pass lets a configuration go live with no person. */
    requirePairedPower?: boolean
  },
): Promise<RecordedCheck> {
  const now = input.now ?? Date.now
  const setup = await readSetupInTime(testStartedAt, input.readSetup, now)
  const start = input.fingerprint(setup)
  const found = input.candidate ? undefined : input.find(start)
  if (found)
    return { ran: false, ok: true, reasons: [], changed: [], costNotes: [], accepted: found.fingerprint }
  let skipped = 0
  let results: CaseResult[] = []
  let heldOut: HeldOutRun | undefined
  const checked = await checkFromTestStart(testStartedAt, {
    ...input,
    readSetup: async () => setup,
    runQuick: async (at) => {
      const ran = await input.runQuick(at)
      skipped = ran.skipped.length
      results = ran.results
      heldOut = ran.heldOut
      return ran
    },
  })
  if (!checked.ran || !checked.ok) return { ...checked, recorded: false, notRecorded: 'no complete measured pass' }
  const failures = await input.runJudge()
  if (failures.length > 0)
    return {
      ...checked,
      ok: false,
      reasons: [...checked.reasons, ...failures.map((f) => `the readiness judge: ${f}`)],
      recorded: false,
      notRecorded: 'the readiness judge failed',
    }
  const complete = completePass({
    ...checked,
    quickCases: input.quickCases,
    skipped,
    judgeCases: input.judgeCases,
    judgePassed: input.judgeCases,
  })
  if (!complete) return { ...checked, recorded: false, notRecorded: 'the check was not complete' }
  const unmeasured = input.requirePairedPower ? pairedUnmeasured(checked.looptrace) : undefined
  if (unmeasured) return { ...checked, recorded: false, notRecorded: unmeasured }
  const latest = await readSetupInTime(testStartedAt, input.readSetup, now)
  if (input.fingerprint(latest) !== start)
    return { ...checked, recorded: false, notRecorded: 'the inputs changed during the run' }
  try {
    input.record({
      version: RECEIPT_VERSION,
      fingerprint: start,
      commit: input.commit(),
      completedAt: new Date(now()).toISOString(),
      quickCases: input.quickCases,
      judgeCases: input.judgeCases,
      caseJudge: {
        advisory: true,
        results: results.flatMap(({ id, caseJudge }) =>
          caseJudge ? [{ id, verdict: caseJudge.verdict }] : [],
        ),
      },
      ...(heldOut ? { heldOut: { seed: heldOut.seed, ids: heldOut.ids } } : {}),
      ...(checked.looptrace ? { looptrace: checked.looptrace } : {}),
    })
  } catch (error) {
    return { ...checked, recorded: false, notRecorded: `the record could not be written: ${String(error)}` }
  }
  return { ...checked, recorded: true }
}
