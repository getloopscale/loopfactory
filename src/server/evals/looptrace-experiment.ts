/**
 * Every `evals:check` as a paired experiment in LoopTrace (#1668). The cases are one dataset of the workspace the
 * factory's key belongs to: the fixed cases in split `fixed`, the held-out pool in split `held_out`, each a synthetic
 * item with its issue, base commit and checks as metadata. A check records the baseline's results and its own over the
 * fixed cases as two external runs over the same dataset version, and reads LoopTrace's paired comparison of them.
 *
 * The held-out draw is LoopTrace's (#1769): `looptraceDraw` creates a run with `heldOut: {count, seed}`, LoopTrace
 * draws that many items of split `held_out` with that seed and records the seed, the count and the drawn items on the
 * run, and the check runs exactly those cases and posts their results to that run, never to the candidate's.
 *
 * The dataset holds only what the suite has (#1896): given every case of `evals/cases.json`, a check deletes the
 * item of a case taken out of it, and a drawn item the check holds no case for fails the check with its id.
 *
 * Only an `inferior` verdict on the pass rate refuses a candidate (`pairedRefusal`); the factory's own thresholds
 * stay as they are until the verdict was compared with them over ten runs. A comparison whose minimum detectable
 * effect is above its margin cannot show the drop the margin guards against (`underpowered`), and an inconclusive
 * one of those is no measured pass where the mode asks for one (`pairedUnmeasured`, #1704). Anything that keeps LoopTrace from
 * answering (tracing off, a network error, a refusal, an answer outside the recorded shape) is recorded as
 * `unreached` with the reason and changes nothing in the gate.
 *
 * Every call goes through the console contract (`trace/contract.ts`): the routes of `TRACE_ROUTES`, under the
 * base that ends in `/v1/lens`, with the factory's key. The shapes read here are those of loop-trace's OpenAPI
 * document at `develop-421be4b`, which `looptrace-openapi.test.ts` checks the routes against.
 */

import { z } from 'zod'

import { cutToBytes, redactSecrets } from '../factory/transcript'
import {
  BASE_VARIABLE,
  traceBase,
  traceHeaders,
  TraceDeleteKeyMissing,
  traceUrl,
  TRACE_ROUTES,
  type TraceEnv,
  type TraceRoute,
} from '../trace/contract'
import type { EvalCase } from './cases'
import { THRESHOLDS, failedForEnvironment, type Baseline, type CaseResult } from './compare'

/** The dataset of the suite's cases. LoopTrace creates it on the first check, or gets it by this name. */
export const EVALS_DATASET = 'loopfactory evals'

/** LoopTrace takes at most this many results in one batch (`ExternalItemResultsBody.items.maxItems`). */
const BATCH = 500
const REQUEST_TIMEOUT_MS = 30_000

export type DatasetCase = Pick<EvalCase, 'id' | 'repository' | 'issueNumber' | 'title' | 'baseSha' | 'checks'>
type Split = 'fixed' | 'held_out'

const verdictSchema = z.enum(['non_inferior', 'inferior', 'inconclusive'])
export type PairedVerdict = z.infer<typeof verdictSchema>

/** The pass rate of `ExperimentPairedComparisonResponse.metrics`, with the fields `TRACE_ROUTES` declares. */
export const passRateSchema = z.object({
  method: z.enum(['wald', 'agresti_min_wald']),
  n: z.number().int(),
  baselineMean: z.number().nullable(),
  candidateMean: z.number().nullable(),
  difference: z.number().nullable(),
  standardError: z.number().nullable(),
  ci95: z.object({ lower: z.number(), upper: z.number() }).nullable(),
  minimumDetectableEffect: z.number().nullable(),
  margin: z.number().nullable(),
  verdict: verdictSchema.nullable(),
})

/** What the receipt keeps of the comparison: the pass rate is the one metric the gate reads. */
export type PassRateComparison = {
  method: 'wald' | 'agresti_min_wald'
  n: number
  difference: number | null
  standardError: number | null
  interval: { lower: number; upper: number } | null
  minimumDetectableEffect: number | null
  margin: number | null
  verdict: PairedVerdict | null
}

/** What the receipt keeps of the paired cost or latency: shown beside the pass rate, never read by the gate. */
export type PairedMean = {
  baselineMean: number | null
  candidateMean: number | null
  difference: number | null
  interval: { lower: number; upper: number } | null
}

export type LooptraceRecord =
  | {
      status: 'reached'
      datasetId: string
      datasetVersion: number
      baselineRunId: string
      candidateRunId: string
      /** The run of the held-out cases LoopTrace drew, with the seed and the items it recorded on it (#1769). */
      heldOut?: { runId: string; seed: string; count: number; traceIds: string[] }
      /** Why LoopTrace made no held-out draw for a check that ran held-out cases: the factory drew them itself. */
      heldOutUnreached?: string
      /** Results of the candidate that were not posted: the environment failed them, or no item holds the case. */
      unposted: string[]
      passRate: PassRateComparison
      /** The cost per case in US dollars, when LoopTrace answered it. */
      cost?: PairedMean
      /** The time per case in milliseconds, when LoopTrace answered it. */
      latency?: PairedMean
    }
  | { status: 'unreached'; reason: string }

/** LoopTrace did not answer, refused, or answered outside the recorded shape. The message says which call. */
export class LooptraceFailure extends Error {
  override name = 'LooptraceFailure'
}

const itemSchema = z.object({
  traceId: z.string(),
  split: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})
const datasetSchema = z.object({ id: z.string(), version: z.number().int() })
const detailSchema = datasetSchema.extend({ items: z.array(itemSchema) })
const itemsSchema = z.object({ items: z.array(itemSchema) })
const runSchema = z.object({ id: z.string(), status: z.string(), datasetVersion: z.number().int().optional() })
const heldOutRunSchema = runSchema.extend({
  heldOut: z.object({ seed: z.string(), count: z.number().int(), itemTraceIds: z.array(z.string()) }),
})
const runsSchema = z.object({
  runs: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      mode: z.string(),
      status: z.string(),
      datasetVersion: z.number().int().optional(),
    }),
  ),
})
const acceptedSchema = z.object({ accepted: z.number().int() })
/** The paired cost or latency of `ExperimentPairedComparisonResponse.metrics`, with `PAIRED_MEAN_FIELDS`. */
export const pairedMeanSchema = z.object({
  baselineMean: z.number().nullable(),
  candidateMean: z.number().nullable(),
  difference: z.number().nullable(),
  ci95: z.object({ lower: z.number(), upper: z.number() }).nullable(),
})
const pairedSchema = z.object({
  metrics: z.object({
    passRate: passRateSchema,
    costUsd: pairedMeanSchema.optional(),
    latencyMs: pairedMeanSchema.optional(),
  }),
})

type Client = { base: string; env: TraceEnv; send: typeof fetch }

/** One call of a route: the answer parsed with `schema`, or a `LooptraceFailure` that names the call. */
async function call<T>(
  client: Client,
  route: TraceRoute,
  schema: z.ZodType<T>,
  request: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
  const query = request.query ? `?${new URLSearchParams(request.query)}` : ''
  const url = `${traceUrl(client.base, route, request.params)}${query}`
  const named = `${route.method} ${url.slice(client.base.length).split('?')[0]}`
  let key: Record<string, string>
  try {
    key = traceHeaders(client.env, route)
  } catch (error) {
    // A delete with no delete key is not sent; it fails as any refused call does, and its caller's handling applies.
    if (error instanceof TraceDeleteKeyMissing) throw new LooptraceFailure(error.message)
    throw error
  }
  let response: Response
  try {
    response = await client.send(url, {
      method: route.method,
      headers: {
        ...key,
        ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new LooptraceFailure(`LoopTrace did not answer ${named}: ${String(error)}`)
  }
  const answer: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    const code = z.object({ code: z.string() }).safeParse(answer)
    throw new LooptraceFailure(
      `LoopTrace answered ${response.status}${code.success ? ` ${code.data.code}` : ''} to ${named}`,
    )
  }
  const parsed = schema.safeParse(answer)
  if (!parsed.success) {
    throw new LooptraceFailure(`LoopTrace answered ${named} outside the recorded shape: ${parsed.error.message}`)
  }
  return parsed.data
}

/** An item is a case at its base commit, in its split: the same case at another base is another item. */
const keyOf = (split: string, caseId: unknown, baseCommit: unknown) =>
  `${split} ${String(caseId)}@${String(baseCommit)}`

/**
 * The items a dataset holds that the suite no longer has (#1896): an item of split `fixed` whose case, at its base
 * commit, is neither a case of `suite` nor one being synced, and an item of split `held_out` whose case is a case of
 * the suite, since a fixed case is never drawn as held out.
 */
function staleItems(
  items: z.infer<typeof itemSchema>[],
  suite: DatasetCase[],
  cases: { split: Split; case: DatasetCase }[],
): string[] {
  const kept = new Set([
    ...suite.map((c) => keyOf('fixed', c.id, c.baseSha)),
    ...cases.filter((c) => c.split === 'fixed').map((c) => keyOf('fixed', c.case.id, c.case.baseSha)),
  ])
  const fixedIds = new Set(suite.map((c) => c.id))
  return items
    .filter((item) =>
      item.split === 'fixed'
        ? !kept.has(keyOf(item.split, item.metadata?.caseId, item.metadata?.baseCommit))
        : item.split === 'held_out' && fixedIds.has(String(item.metadata?.caseId)),
    )
    .map((item) => item.traceId)
}

/**
 * The dataset with an item for every case, added only where none is there yet, so a check of the same cases
 * adds nothing and keeps the version. Given the whole suite, the items of cases it no longer has are deleted first
 * (`staleItems`); a delete LoopTrace refuses, or one not sent for want of `FACTORY_TRACE_DELETE_TOKEN`, is logged
 * and the item kept.
 * Answers the dataset, its version and the item of each case by split.
 */
async function syncDataset(
  client: Client,
  cases: { split: Split; case: DatasetCase }[],
  suite?: DatasetCase[],
): Promise<{
  id: string
  version: number
  items: Map<string, string>
  /** What each item holds, by its trace id. */
  held: Map<string, { caseId?: string; baseCommit?: string }>
}> {
  const { id } = await call(client, TRACE_ROUTES.datasetEnsure, datasetSchema, { body: { name: EVALS_DATASET } })
  const detail = await call(client, TRACE_ROUTES.datasetDetail, detailSchema, { params: { datasetId: id } })
  let version = detail.version
  let listed = detail.items
  for (const traceId of suite ? staleItems(detail.items, suite, cases) : []) {
    try {
      const after = await call(client, TRACE_ROUTES.datasetItemDelete, detailSchema, {
        params: { datasetId: id, traceId },
      })
      version = after.version
      listed = after.items
    } catch (error) {
      if (!(error instanceof LooptraceFailure)) throw error
      console.warn(JSON.stringify({ event: 'eval_looptrace_prune_failed', traceId, reason: error.message }))
    }
  }
  const items = new Map<string, string>()
  const held = new Map<string, { caseId?: string; baseCommit?: string }>()
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const index = (list: z.infer<typeof itemSchema>[]) => {
    for (const item of list) {
      items.set(keyOf(item.split, item.metadata?.caseId, item.metadata?.baseCommit), item.traceId)
      held.set(item.traceId, { caseId: text(item.metadata?.caseId), baseCommit: text(item.metadata?.baseCommit) })
    }
  }
  index(listed)
  for (const { split, case: c } of cases) {
    const key = keyOf(split, c.id, c.baseSha)
    if (items.has(key)) continue
    const added = await call(client, TRACE_ROUTES.datasetItemAdd, itemsSchema.merge(datasetSchema), {
      params: { datasetId: id },
      body: {
        input: redactSecrets(`${c.id}: ${c.title}`),
        split,
        metadata: {
          caseId: c.id,
          repository: c.repository,
          issue: c.issueNumber,
          baseCommit: c.baseSha,
          checks: c.checks.map(({ name, command }) => ({ name, command })),
        },
      },
    })
    index(added.items)
    version = added.version
    if (!items.has(key)) throw new LooptraceFailure(`LoopTrace did not keep the item of ${c.id}`)
  }
  return { id, version, items, held }
}

/**
 * A case's result as LoopTrace takes it. A case has no graded score, so its score is its pass, as a number. A quick
 * case run again after a failure (#2051) stays one paired observation, its first run, as the comparison always took
 * it; every run, in order, and the majority the gate read are in `output`.
 */
function resultItem(traceId: string, r: CaseResult) {
  const costed = Number.isFinite(r.costUsd) && r.costUsd >= 0 && r.costComplete !== false
  const passed = r.repeated?.runs[0]?.passed ?? r.passed
  return {
    datasetItemTraceId: traceId,
    passed,
    score: passed ? 1 : 0,
    ...(costed ? { costUsd: r.costUsd } : {}),
    latencyMs: Math.max(0, Math.round(r.durationMs)),
    ...(r.repeated ? { output: repeatOutput(r) } : {}),
  }
}

/** `ExternalItemResultsBody.items[].output.maxLength`. */
const OUTPUT_LIMIT = 262_144
/** The most of one run's reason LoopTrace gets, the cut `run-case.ts` puts on an agent's words. */
const REASON_MAX_BYTES = 300

/**
 * The runs of a repeated case as the item's output. A reason can hold an agent's or a reviewer's words, so each is
 * redacted and then cut (a cut never leaves half a token), and the whole stays under LoopTrace's limit.
 */
function repeatOutput(r: CaseResult): string {
  const repeated = r.repeated!
  const room = Math.floor(OUTPUT_LIMIT / (8 * Math.max(1, repeated.runs.length))) - 256
  const max = Math.max(0, Math.min(REASON_MAX_BYTES, room))
  const runs = repeated.runs.map((one) => ({ ...one, reason: cutToBytes(redactSecrets(one.reason), max) }))
  return JSON.stringify({ repeats: { planned: repeated.planned, majorityPassed: r.passed, runs } })
}

/** The body that creates an external run over that version of the dataset. */
const runBody = (dataset: { id: string; version: number }, name: string) => ({
  datasetId: dataset.id,
  name,
  mode: 'external',
  variant: { name },
  datasetVersion: dataset.version,
})

/** Posts `results` to a run in batches and finishes it. */
async function postAndFinish(client: Client, runId: string, results: ReturnType<typeof resultItem>[]): Promise<void> {
  for (let at = 0; at < results.length; at += BATCH) {
    await call(client, TRACE_ROUTES.experimentRunItems, acceptedSchema, {
      params: { runId },
      body: { items: results.slice(at, at + BATCH) },
    })
  }
  await call(client, TRACE_ROUTES.experimentRunFinish, runSchema, { params: { runId } })
}

/** An external run of `results` over that version of the dataset, posted in batches and finished. */
async function recordRun(
  client: Client,
  dataset: { id: string; version: number },
  name: string,
  results: ReturnType<typeof resultItem>[],
): Promise<string> {
  const run = await call(client, TRACE_ROUTES.experimentRunCreate, runSchema, { body: runBody(dataset, name) })
  await postAndFinish(client, run.id, results)
  return run.id
}

/**
 * The baseline's run over this version: one a check already recorded for the same baseline is reused, since the
 * baseline's results do not change, so a check whose dataset did not move adds one run, its own.
 */
async function baselineRun(
  client: Client,
  dataset: { id: string; version: number },
  baseline: Baseline,
  traceOf: (id: string) => string | undefined,
): Promise<string> {
  const name = `baseline ${baseline.commit} ${baseline.ranAt}`
  const { runs } = await call(client, TRACE_ROUTES.experimentRuns, runsSchema, {
    query: { datasetId: dataset.id },
  })
  const kept = runs.find(
    (r) =>
      r.name === name &&
      r.mode === 'external' &&
      r.status === 'completed' &&
      r.datasetVersion === dataset.version,
  )
  if (kept) return kept.id
  const results = baseline.results.flatMap((r) => {
    const traceId = traceOf(r.id)
    return traceId && !failedForEnvironment(r) ? [resultItem(traceId, r)] : []
  })
  return recordRun(client, dataset, name, results)
}

/** The held-out draw LoopTrace made for a check, or why it was not reached (#1769). */
export type HeldOutDraw =
  | {
      status: 'reached'
      datasetId: string
      datasetVersion: number
      /** The run LoopTrace drew into; the check posts the held-out results here. */
      runId: string
      /** The seed and the count LoopTrace recorded on the run. */
      seed: string
      count: number
      /** Each item LoopTrace drew, with the case and base commit it holds. */
      drawn: { traceId: string; caseId?: string; baseCommit?: string }[]
    }
  | { status: 'unreached'; reason: string }

export type DrawInput = {
  env: TraceEnv
  send?: typeof fetch
  /** Every fixed case of the suite, synced as split `fixed` so the version does not move after the draw. */
  fixed: DatasetCase[]
  /** The held-out cases LoopTrace may draw from, synced as split `held_out`. */
  pool: DatasetCase[]
  /** Every case of `evals/cases.json`. Given, the items of cases it no longer has are deleted (#1896). */
  suite?: DatasetCase[]
  count: number
  seed: string
  /** What the candidate is, as `pairedExperiment` names it. */
  candidate: string
}

async function draw(client: Client, input: DrawInput): Promise<HeldOutDraw> {
  const dataset = await syncDataset(
    client,
    [
      ...input.fixed.map((c) => ({ split: 'fixed' as const, case: c })),
      ...input.pool.map((c) => ({ split: 'held_out' as const, case: c })),
    ],
    input.suite,
  )
  const run = await call(client, TRACE_ROUTES.experimentRunCreate, heldOutRunSchema, {
    body: {
      ...runBody(dataset, `held-out ${input.candidate}`),
      heldOut: { count: input.count, seed: input.seed },
    },
  })
  return {
    status: 'reached',
    datasetId: dataset.id,
    datasetVersion: run.datasetVersion ?? dataset.version,
    runId: run.id,
    seed: run.heldOut.seed,
    count: run.heldOut.count,
    drawn: run.heldOut.itemTraceIds.map((traceId) => ({ traceId, ...dataset.held.get(traceId) })),
  }
}

/**
 * Has LoopTrace draw a check's held-out cases (#1769): the pool is synced into the dataset as split `held_out`, and a
 * run is created with `heldOut: {count, seed}`. It never throws: a refusal (`NOT_ENOUGH_HELD_OUT`), tracing off or
 * any other failure is `unreached` with the reason, and the check draws by its own seed as it did before.
 */
export async function looptraceDraw(input: DrawInput): Promise<HeldOutDraw> {
  let drawn: HeldOutDraw
  try {
    const base = traceBase(input.env)
    drawn = base
      ? await draw({ base, env: input.env, send: input.send ?? fetch }, input)
      : { status: 'unreached', reason: `tracing is off: ${BASE_VARIABLE} is not set` }
  } catch (error) {
    drawn = { status: 'unreached', reason: error instanceof Error ? error.message : String(error) }
  }
  if (drawn.status === 'unreached') {
    console.warn(JSON.stringify({ event: 'eval_looptrace_draw_unreached', reason: drawn.reason }))
  }
  return drawn
}

/**
 * The held-out cases a check runs. With a draw LoopTrace made, the cases of the pool its items hold (same case, same
 * base commit) under LoopTrace's seed; an item no case of the pool holds stays in `ids` and is named in `missing`,
 * which fails the check (#1896). With none, the first `count` of the pool, which the caller ranked by `seed`, as the
 * factory drew before.
 */
export function heldOutChoice<C extends DatasetCase>(
  drawn: HeldOutDraw | undefined,
  pool: C[],
  count: number,
  seed: string,
): { seed: string; ids: string[]; cases: C[]; missing: string[] } {
  if (drawn?.status !== 'reached') {
    const cases = pool.slice(0, Math.max(0, count))
    return { seed, ids: cases.map((c) => c.id), cases, missing: [] }
  }
  const cases: C[] = []
  const ids: string[] = []
  const missing: string[] = []
  for (const item of drawn.drawn) {
    const found = pool.find((c) => c.id === item.caseId && c.baseSha === item.baseCommit)
    if (found && !cases.includes(found)) cases.push(found)
    ids.push(item.caseId ?? item.traceId)
    if (!found) missing.push(item.caseId ?? item.traceId)
  }
  return { seed: drawn.seed, ids, cases, missing }
}

export type ExperimentInput = {
  env: TraceEnv
  send?: typeof fetch
  /** Every fixed case of the suite, run or not. */
  fixed: DatasetCase[]
  /** Every case of `evals/cases.json`. Given, the items of cases it no longer has are deleted (#1896). */
  suite?: DatasetCase[]
  /** The held-out draw of this check (`looptraceDraw`); one LoopTrace did not make leaves the record unreached. */
  draw?: HeldOutDraw
  baseline: Baseline
  /** What the candidate is: its commit, or the revision an evaluation measures. */
  candidate: string
  run: { results: CaseResult[]; heldOut?: { results: CaseResult[] } }
  /** The pass rate's non-inferiority margin; the same drop the factory's own pass-rate rule tolerates. */
  margin?: number
}

async function experiment(client: Client, input: ExperimentInput): Promise<LooptraceRecord> {
  // The held-out cases are LoopTrace's draw. A draw it did not make leaves the comparison of the fixed cases, and so
  // the refusal of an inferior candidate, as it is: only the held-out results go unposted, and the record says why.
  const drawn = input.draw?.status === 'reached' ? input.draw : undefined
  const heldOutUnreached = input.draw?.status === 'unreached' ? input.draw.reason : undefined
  const dataset = await syncDataset(
    client,
    input.fixed.map((c) => ({ split: 'fixed' as const, case: c })),
    input.suite,
  )
  const bases = new Map(input.fixed.map((c) => [c.id, c.baseSha]))
  const traceOf = (id: string) => {
    const base = bases.get(id)
    return base === undefined ? undefined : dataset.items.get(keyOf('fixed', id, base))
  }
  const unposted: string[] = []
  const take = (results: CaseResult[], trace: (id: string) => string | undefined) =>
    results.flatMap((r) => {
      const traceId = trace(r.id)
      if (traceId && !failedForEnvironment(r)) return [resultItem(traceId, r)]
      unposted.push(r.id)
      return []
    })
  const posted = take(input.run.results, traceOf)
  // A held-out result goes only to the run LoopTrace drew it in, and only for an item it drew.
  const heldOut = take(input.run.heldOut?.results ?? [], (id) => drawn?.drawn.find((d) => d.caseId === id)?.traceId)
  const baselineRunId = await baselineRun(client, dataset, input.baseline, traceOf)
  const candidateRunId = await recordRun(client, dataset, `candidate ${input.candidate}`, posted)
  if (drawn) await postAndFinish(client, drawn.runId, heldOut)
  const { metrics } = await call(client, TRACE_ROUTES.pairedComparison, pairedSchema, {
    query: {
      baseline: baselineRunId,
      candidate: candidateRunId,
      passRateMargin: String(input.margin ?? THRESHOLDS.passRateDrop),
    },
  })
  const p = metrics.passRate
  const mean = (m: z.infer<typeof pairedMeanSchema>): PairedMean => ({
    baselineMean: m.baselineMean,
    candidateMean: m.candidateMean,
    difference: m.difference,
    interval: m.ci95,
  })
  return {
    status: 'reached',
    datasetId: dataset.id,
    datasetVersion: dataset.version,
    baselineRunId,
    candidateRunId,
    ...(drawn
      ? {
          heldOut: {
            runId: drawn.runId,
            seed: drawn.seed,
            count: drawn.count,
            traceIds: drawn.drawn.map((d) => d.traceId),
          },
        }
      : {}),
    ...(heldOutUnreached ? { heldOutUnreached } : {}),
    unposted,
    passRate: {
      method: p.method,
      n: p.n,
      difference: p.difference,
      standardError: p.standardError,
      interval: p.ci95,
      minimumDetectableEffect: p.minimumDetectableEffect,
      margin: p.margin,
      verdict: p.verdict,
    },
    ...(metrics.costUsd ? { cost: mean(metrics.costUsd) } : {}),
    ...(metrics.latencyMs ? { latency: mean(metrics.latencyMs) } : {}),
  }
}

/**
 * The check's experiment in LoopTrace and its paired verdict. It never throws: whatever keeps LoopTrace from
 * answering is `unreached` with the reason, logged, and the gate goes on as it would without LoopTrace.
 */
export async function pairedExperiment(input: ExperimentInput): Promise<LooptraceRecord> {
  let record: LooptraceRecord
  try {
    const base = traceBase(input.env)
    record = base
      ? await experiment({ base, env: input.env, send: input.send ?? fetch }, input)
      : { status: 'unreached', reason: `tracing is off: ${BASE_VARIABLE} is not set` }
  } catch (error) {
    record = { status: 'unreached', reason: error instanceof Error ? error.message : String(error) }
  }
  if (record.status === 'unreached') {
    console.warn(JSON.stringify({ event: 'eval_looptrace_unreached', reason: record.reason }))
  }
  return record
}

const points = (value: number | null | undefined) =>
  value === null || value === undefined ? 'unknown' : `${Math.round(value * 100)}`

/** The reason the gate refuses a candidate for, when the paired verdict calls it inferior on the pass rate. */
export function pairedRefusal(record: LooptraceRecord | undefined): string | undefined {
  if (record?.status !== 'reached' || record.passRate.verdict !== 'inferior') return undefined
  const p = record.passRate
  const interval = p.interval ? `${points(p.interval.lower)} to ${points(p.interval.upper)} points` : 'unknown'
  return (
    `LoopTrace's paired comparison calls the candidate inferior on the pass rate: a difference of ${points(p.difference)} points, ` +
    `95% interval ${interval}, against a margin of ${points(p.margin)} points ` +
    `(minimum detectable effect ${points(p.minimumDetectableEffect)} points, ${p.n} paired cases)`
  )
}

const signed = (value: number, show: (n: number) => string) =>
  `${value < 0 ? '-' : '+'}${show(Math.abs(value))}`
const dollars = (n: number) => `$${n.toFixed(2)}`
const seconds = (n: number) => `${(n / 1000).toFixed(1)} s`

function meanNote(what: string, m: PairedMean | undefined, show: (n: number) => string): string | undefined {
  if (!m || m.baselineMean === null || m.candidateMean === null || m.difference === null) return undefined
  const interval = m.interval
    ? `, 95% interval ${signed(m.interval.lower, show)} to ${signed(m.interval.upper, show)}`
    : ''
  return (
    `LoopTrace's paired comparison: ${what} per case ${show(m.baselineMean)} in the baseline, ` +
    `${show(m.candidateMean)} now (${signed(m.difference, show)}${interval})`
  )
}

/** The paired cost and latency, printed beside the pass rate. They never refuse a candidate. */
export function pairedNotes(record: LooptraceRecord | undefined): string[] {
  if (record?.status !== 'reached') return []
  return [meanNote('cost', record.cost, dollars), meanNote('time', record.latency, seconds)].filter(
    (n): n is string => n !== undefined,
  )
}

/**
 * Why the comparison cannot show a drop as large as its margin: its minimum detectable effect is above the margin,
 * or, for a verdict that is not `non_inferior`, unknown (#1704). Nothing when LoopTrace was not reached, and nothing
 * for an `inferior` verdict, whose refusal names the minimum detectable effect already.
 */
export function underpowered(record: LooptraceRecord | undefined): string | undefined {
  if (record?.status !== 'reached') return undefined
  const p = record.passRate
  if (p.verdict === 'inferior') return undefined
  const effect = p.minimumDetectableEffect
  const known = effect !== null && p.margin !== null
  if (known ? effect <= p.margin! : p.verdict === 'non_inferior') return undefined
  const size = effect === null ? 'unknown' : `${points(effect)} points`
  const above = known ? `above the margin of ${points(p.margin)} points` : `against a margin of ${points(p.margin)} points`
  return (
    `LoopTrace's paired comparison is underpowered: its minimum detectable effect is ${size}, ${above}, ` +
    `so ${p.n} paired cases cannot show a drop the margin guards against (verdict ${p.verdict ?? 'none'})`
  )
}

/**
 * The reason a comparison leaves the candidate unmeasured: no verdict of non-inferiority, and no power to find it
 * inferior (#1704). Such a check is no pass for an automatic integration; LoopTrace not reached is no such reason.
 */
export function pairedUnmeasured(record: LooptraceRecord | undefined): string | undefined {
  if (record?.status !== 'reached' || record.passRate.verdict === 'non_inferior') return undefined
  return underpowered(record)
}
