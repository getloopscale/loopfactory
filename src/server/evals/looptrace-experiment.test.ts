import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { RECORDED_OPENAPI_FILE, TRACE_ROUTES } from '../trace/contract'
import type { Pass } from './check-receipt'
import type { Baseline, CaseResult } from './compare'
import {
  EVALS_DATASET,
  heldOutChoice,
  looptraceDraw,
  pairedExperiment,
  pairedUnmeasured,
  passRateSchema,
  underpowered,
  type DatasetCase,
  type HeldOutDraw,
  type LooptraceRecord,
  type PassRateComparison,
} from './looptrace-experiment'
import { checkWithRecord, type QuickRun } from './suite'

/**
 * LoopTrace's own OpenAPI document at loop-trace `v0.72.1` (released 2026-12-28), which holds #72 and #73.
 * The stub below answers only what this document describes, and refuses a request body it does not.
 */
const document = JSON.parse(
  readFileSync(join(__dirname, '../../test/recorded', RECORDED_OPENAPI_FILE), 'utf8'),
) as { components: { schemas: Record<string, Schema> } }

type Schema = {
  $ref?: string
  type?: string
  nullable?: boolean
  enum?: unknown[]
  properties?: Record<string, Schema>
  required?: string[]
  additionalProperties?: boolean | Schema
  items?: Schema
  anyOf?: Schema[]
  minItems?: number
  maxItems?: number
  minimum?: number
  minLength?: number
}

const resolve = (schema: Schema): Schema =>
  schema.$ref ? resolve(document.components.schemas[schema.$ref.replace('#/components/schemas/', '')]!) : schema

/** What in `value` the schema does not allow, by path; empty when it conforms. The subset of OpenAPI 3.0 the document uses. */
function violations(value: unknown, given: Schema, path = '$'): string[] {
  const schema = resolve(given)
  if (value === null) return schema.nullable || schema.type === undefined ? [] : [`${path} is null`]
  if (schema.anyOf) {
    return schema.anyOf.some((s) => violations(value, s, path).length === 0) ? [] : [`${path} matches no anyOf`]
  }
  if (schema.enum && !schema.enum.includes(value)) return [`${path} is not one of ${schema.enum.join(', ')}`]
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') return [`${path} is not a string`]
      return value.length < (schema.minLength ?? 0) ? [`${path} is too short`] : []
    case 'integer':
    case 'number':
      if (typeof value !== 'number' || (schema.type === 'integer' && !Number.isInteger(value)))
        return [`${path} is not an ${schema.type}`]
      return value < (schema.minimum ?? -Infinity) ? [`${path} is below ${schema.minimum}`] : []
    case 'boolean':
      return typeof value === 'boolean' ? [] : [`${path} is not a boolean`]
    case 'array': {
      if (!Array.isArray(value)) return [`${path} is not an array`]
      const size =
        value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)
          ? [`${path} has ${value.length} items`]
          : []
      return [...size, ...value.flatMap((v, i) => violations(v, schema.items ?? {}, `${path}[${i}]`))]
    }
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) return [`${path} is not an object`]
      const record = value as Record<string, unknown>
      const missing = (schema.required ?? []).filter((k) => record[k] === undefined).map((k) => `${path}.${k} is missing`)
      const fields = Object.entries(record).flatMap(([k, v]) => {
        const property = schema.properties?.[k]
        if (property) return violations(v, property, `${path}.${k}`)
        if (schema.additionalProperties === false) return [`${path}.${k} is not described`]
        return typeof schema.additionalProperties === 'object' ? violations(v, schema.additionalProperties, `${path}.${k}`) : []
      })
      return [...missing, ...fields]
    }
    default:
      return []
  }
}

const component = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` })

const BASE = 'http://127.0.0.1:4320/v1/lens'
const TOKEN = 'loopscale_live_test'
/** The key that holds only `observability:delete` (#1925). */
const DELETE_TOKEN = 'loopscale_live_delete'
const env = { FACTORY_TRACE_BASE_URL: BASE, FACTORY_TRACE_TOKEN: TOKEN, FACTORY_TRACE_DELETE_TOKEN: DELETE_TOKEN }

type Verdict = 'non_inferior' | 'inferior' | 'inconclusive'
type StubItem = { traceId: string; split: string; metadata?: Record<string, unknown>; inputSnapshot?: string; createdAt: string }
type StubRun = Record<string, unknown> & { id: string; datasetId: string; status: string; datasetVersion: number }

/** LoopTrace over `/v1/lens` as the recorded document describes it, holding what it was sent. */
function stubLooptrace(
  verdict: Verdict = 'non_inferior',
  minimumDetectableEffect = 0.35,
  options: { refuseDelete?: boolean } = {},
) {
  const createdAt = '2026-12-28T12:00:00.000Z'
  const datasets = new Map<string, { id: string; name: string; version: number; items: StubItem[] }>()
  const runs = new Map<string, StubRun>()
  const posted = new Map<string, Record<string, unknown>[]>()
  const comparisons: string[] = []
  const created: Record<string, unknown>[] = []
  const deleted: string[] = []
  let next = 0
  const answer = (body: unknown, schema: string) => {
    const wrong = violations(body, component(schema))
    if (wrong.length) throw new Error(`the stub answered outside ${schema}: ${wrong.join('; ')}`)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const refuse = (status: number, code: string) =>
    new Response(JSON.stringify({ code, message: code }), { status, headers: { 'content-type': 'application/json' } })
  const conforms = (body: unknown, schema: string) => {
    const wrong = violations(body, component(schema))
    if (wrong.length) throw new Error(`the factory sent a body outside ${schema}: ${wrong.join('; ')}`)
  }
  const detail = (d: { id: string; name: string; version: number; items: StubItem[] }) => ({
    id: d.id,
    name: d.name,
    createdAt,
    version: d.version,
    items: d.items,
  })
  const send = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    // As the Console checks a scope by method (#1925): a delete goes with the delete key, anything else with the main one.
    const key = method === 'DELETE' ? DELETE_TOKEN : TOKEN
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${key}`) return refuse(403, 'FORBIDDEN')
    if (!url.pathname.startsWith('/v1/lens/')) return refuse(404, 'NOT_FOUND')
    const path = url.pathname.slice('/v1/lens'.length)
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    let match: RegExpExecArray | null
    if (method === 'POST' && path === '/datasets') {
      const name = String(body?.name)
      const found = [...datasets.values()].find((d) => d.name === name)
      const d = found ?? { id: `00000000-0000-4000-8000-00000000000${next++}`, name, version: 1, items: [] }
      datasets.set(d.id, d)
      return answer({ id: d.id, name, createdAt, version: d.version, itemCount: d.items.length }, 'Dataset')
    }
    if (method === 'GET' && (match = /^\/datasets\/([^/]+)$/.exec(path))) {
      const d = datasets.get(match[1]!)
      return d ? answer(detail(d), 'DatasetDetail') : refuse(404, 'NOT_FOUND')
    }
    if (method === 'POST' && (match = /^\/datasets\/([^/]+)\/items$/.exec(path))) {
      conforms(body, 'DatasetItemCreateBody')
      const d = datasets.get(match[1]!)
      if (!d) return refuse(404, 'NOT_FOUND')
      d.items.unshift({
        traceId: `replay-${next++}`,
        inputSnapshot: String(body!.input),
        split: String(body!.split ?? 'fixed'),
        ...(body!.metadata ? { metadata: body!.metadata as Record<string, unknown> } : {}),
        createdAt,
      })
      d.version += 1
      return answer(detail(d), 'DatasetDetail')
    }
    if (method === 'DELETE' && (match = /^\/datasets\/([^/]+)\/items\/([^/]+)$/.exec(path))) {
      // The key needs `observability:delete`; one without it is refused as the console refuses a scope.
      if (options.refuseDelete) return refuse(403, 'FORBIDDEN')
      const d = datasets.get(match[1]!)
      const at = d?.items.findIndex((i) => i.traceId === decodeURIComponent(match![2]!)) ?? -1
      if (!d || at < 0) return refuse(404, 'NOT_FOUND')
      deleted.push(d.items[at]!.traceId)
      d.items.splice(at, 1)
      d.version += 1
      return answer(detail(d), 'DatasetDetail')
    }
    if (method === 'GET' && path === '/experiment-runs') {
      const all = [...runs.values()].filter((r) => r.datasetId === url.searchParams.get('datasetId'))
      return answer({ runs: all }, 'ExperimentRunsListResponse')
    }
    if (method === 'POST' && path === '/experiment-runs') {
      conforms(body, 'ExperimentRunCreateBody')
      const d = datasets.get(String(body!.datasetId))
      if (!d) return refuse(404, 'DATASET_NOT_FOUND')
      if (body!.datasetVersion !== d.version) return refuse(409, 'DATASET_VERSION_CONFLICT')
      created.push(body!)
      // loop-trace #72: `count` items of split `held_out`, ranked by the seed, and only those are run.
      let heldOut: { seed: string; count: number; itemTraceIds: string[] } | undefined
      if (body!.heldOut) {
        const { count, seed } = body!.heldOut as { count: number; seed: string | number }
        const rank = (traceId: string) => createHash('sha256').update(`${seed}:${traceId}`).digest('hex')
        const pool = d.items.filter((i) => i.split === 'held_out').map((i) => i.traceId)
        if (pool.length < count) return refuse(409, 'NOT_ENOUGH_HELD_OUT')
        const drawn = pool.sort((a, b) => (rank(a) < rank(b) ? -1 : 1)).slice(0, count)
        heldOut = { seed: String(seed), count, itemTraceIds: drawn }
      }
      const run: StubRun = {
        id: `run-${next++}`,
        datasetId: d.id,
        name: String(body!.name),
        mode: 'external',
        variant: body!.variant as Record<string, unknown>,
        datasetVersion: d.version,
        ...(heldOut ? { heldOut } : {}),
        status: 'running',
        truncated: false,
        itemCount: 0,
        passCount: 0,
        totalCostUsd: 0,
        createdBy: 'factory',
        createdAt,
      }
      runs.set(run.id, run)
      posted.set(run.id, [])
      return answer(run, 'ExperimentRun')
    }
    if (method === 'POST' && (match = /^\/experiment-runs\/([^/]+)\/items$/.exec(path))) {
      conforms(body, 'ExternalItemResultsBody')
      const run = runs.get(match[1]!)
      if (!run) return refuse(404, 'RUN_NOT_FOUND')
      if (run.status !== 'running') return refuse(409, 'RUN_FINISHED')
      const known = new Set(datasets.get(run.datasetId)!.items.map((i) => i.traceId))
      const items = body!.items as Record<string, unknown>[]
      if (items.some((i) => !known.has(String(i.datasetItemTraceId)))) return refuse(400, 'UNKNOWN_ITEMS')
      const drawn = (run.heldOut as { itemTraceIds: string[] } | undefined)?.itemTraceIds
      if (drawn && items.some((i) => !drawn.includes(String(i.datasetItemTraceId))))
        return refuse(400, 'ITEMS_NOT_DRAWN')
      posted.get(run.id)!.push(...items)
      run.itemCount = posted.get(run.id)!.length
      run.passCount = posted.get(run.id)!.filter((i) => i.passed).length
      return answer({ accepted: items.length, run }, 'ExperimentRunItemsAcceptedResponse')
    }
    if (method === 'POST' && (match = /^\/experiment-runs\/([^/]+)\/finish$/.exec(path))) {
      const run = runs.get(match[1]!)
      if (!run) return refuse(404, 'RUN_NOT_FOUND')
      run.status = 'completed'
      run.finishedAt = createdAt
      return answer(run, 'ExperimentRun')
    }
    if (method === 'GET' && path === '/experiment-runs/paired-comparison') {
      const baseline = runs.get(url.searchParams.get('baseline') ?? '')
      const candidate = runs.get(url.searchParams.get('candidate') ?? '')
      if (!baseline || !candidate) return refuse(404, 'RUN_NOT_FOUND')
      if (baseline.status === 'running' || candidate.status === 'running') return refuse(409, 'RUN_NOT_FINISHED')
      if (baseline.datasetVersion !== candidate.datasetVersion) return refuse(409, 'RUNS_NOT_PAIRABLE')
      comparisons.push(url.search)
      const ids = (run: StubRun) => posted.get(run.id)!.map((i) => String(i.datasetItemTraceId))
      const paired = ids(baseline).filter((id) => ids(candidate).includes(id))
      const margin = Number(url.searchParams.get('passRateMargin'))
      const metric = (direction: string, method: string) => ({
        direction,
        method,
        n: paired.length,
        baselineMean: 1,
        candidateMean: verdict === 'inferior' ? 0.6 : 1,
        difference: verdict === 'inferior' ? -0.4 : 0,
        standardError: 0.12,
        ci95: verdict === 'inferior' ? { lower: -0.7, upper: -0.1 } : { lower: -0.3, upper: 0.25 },
        minimumDetectableEffect,
        margin,
        verdict,
      })
      const empty = (direction: string) => ({
        ...metric(direction, 'wald'),
        margin: null,
        verdict: null,
      })
      return answer(
        {
          n: paired.length,
          discordantPairs: { total: 0, baselinePassedOnly: 0, candidatePassedOnly: 0 },
          missingInBaseline: ids(candidate).filter((id) => !ids(baseline).includes(id)),
          missingInCandidate: ids(baseline).filter((id) => !ids(candidate).includes(id)),
          confidenceLevel: 0.95,
          power: 0.8,
          alpha: 0.05,
          metrics: {
            passRate: metric('higher_is_better', 'agresti_min_wald'),
            score: empty('higher_is_better'),
            costUsd: {
              ...empty('lower_is_better'),
              baselineMean: 1.5,
              candidateMean: 1.8,
              difference: 0.3,
              ci95: { lower: 0.1, upper: 0.5 },
            },
            latencyMs: {
              ...empty('lower_is_better'),
              baselineMean: 60_000,
              candidateMean: 54_000,
              difference: -6_000,
              ci95: { lower: -9_000, upper: -3_000 },
            },
          },
          baselineRunId: baseline.id,
          candidateRunId: candidate.id,
          datasetId: baseline.datasetId,
          datasetVersion: baseline.datasetVersion,
        },
        'ExperimentPairedComparisonResponse',
      )
    }
    return refuse(404, 'NOT_FOUND')
  }
  return { send, datasets, runs, posted, comparisons, created, deleted }
}

const caseOf = (n: number): DatasetCase => ({
  id: `o/app#${n}`,
  repository: 'o/app',
  issueNumber: n,
  title: `Issue ${n}`,
  baseSha: `base${n}`,
  checks: [{ name: 'test', command: 'pnpm test' }],
})
const result = (n: number, passed = true): CaseResult => ({
  id: `o/app#${n}`,
  passed,
  reason: passed ? 'approved' : 'the reviewer asked for changes',
  costUsd: 1.5,
  durationMs: 60_000 + n,
  attempts: 1,
  reviewRounds: 1,
  reachedVerdict: true,
})

const fixed = [1, 2, 3, 4].map(caseOf)
const heldOut = [7, 8].map(caseOf)
const baseline: Baseline = {
  commit: 'b'.repeat(40),
  ranAt: '2026-12-20T00:00:00.000Z',
  setup: { builder: 'claude-code' },
  results: [1, 2, 3, 4].map((n) => result(n)),
}
const quickRun = (over: Partial<QuickRun> = {}): QuickRun => ({
  results: baseline.results,
  skipped: [],
  heldOut: { seed: 'feed', ids: heldOut.map((c) => c.id), results: [result(7), result(8)] },
  ...over,
})

/**
 * One `evals:check` through the gate, the receipt it records and what LoopTrace was sent. With LoopTrace, the
 * held-out cases are those its draw names (`looptraceDraw`), or the factory's own first `count` of the pool when it
 * was not reached, as `suite.evals.test.ts` runs them; each passes unless `heldOutPassed` is false.
 */
async function check(options: {
  send?: typeof fetch
  env?: Record<string, string>
  run?: QuickRun
  paired?: boolean
  requirePairedPower?: boolean
  pool?: DatasetCase[]
  count?: number
  heldOutPassed?: boolean
  /** The fixed cases of this check; the four of the baseline unless told otherwise. */
  fixed?: DatasetCase[]
  /** Every case of `evals/cases.json`, given to the draw and the experiment (#1896). */
  suite?: DatasetCase[]
}) {
  const fixedCases = options.fixed ?? fixed
  const records: Pass[] = []
  const pool = options.pool ?? heldOut
  const count = options.count ?? 2
  let drawn: HeldOutDraw | undefined
  const checked = await checkWithRecord(Date.now(), {
    baseline,
    changedPaths: ['src/server/agents/chat.ts'],
    quickIds: baseline.results.map((r) => r.id),
    quickCases: 4,
    judgeCases: 2,
    readSetup: async () => baseline.setup,
    runQuick: async () => {
      const ran = options.run ?? quickRun()
      if (options.paired === false) return ran
      drawn = await looptraceDraw({
        env: options.env ?? env,
        send: options.send,
        fixed: fixedCases,
        ...(options.suite ? { suite: options.suite } : {}),
        pool,
        count,
        seed: 'feed',
        candidate: 'c'.repeat(40),
      })
      const choice = heldOutChoice(drawn, pool, count, 'feed')
      const results = choice.cases.map((c) => result(c.issueNumber, options.heldOutPassed ?? true))
      return {
        ...ran,
        heldOut: {
          seed: choice.seed,
          ids: choice.ids,
          results,
          ...(choice.missing.length ? { missing: choice.missing } : {}),
        },
      }
    },
    runJudge: async () => [],
    fingerprint: () => 'print',
    find: () => undefined,
    record: (pass) => records.push(pass),
    commit: () => 'c'.repeat(40),
    ...(options.requirePairedPower ? { requirePairedPower: true } : {}),
    ...(options.paired === false
      ? {}
      : {
          paired: (ran: QuickRun) =>
            pairedExperiment({
              env: options.env ?? env,
              send: options.send,
              fixed: fixedCases,
              ...(options.suite ? { suite: options.suite } : {}),
              draw: drawn,
              baseline,
              candidate: 'c'.repeat(40),
              run: ran,
            }),
        }),
  })
  return { checked, records }
}

describe('an evals:check against LoopTrace (#1668)', () => {
  it('keeps one dataset item per case, one candidate run per check over the fixed cases and one held-out run', async () => {
    const looptrace = stubLooptrace()
    const first = await check({ send: looptrace.send as typeof fetch })

    const [dataset] = [...looptrace.datasets.values()]
    expect(dataset!.name).toBe(EVALS_DATASET)
    expect(dataset!.items.map((i) => [i.metadata?.caseId, i.split]).sort()).toEqual([
      ['o/app#1', 'fixed'],
      ['o/app#2', 'fixed'],
      ['o/app#3', 'fixed'],
      ['o/app#4', 'fixed'],
      ['o/app#7', 'held_out'],
      ['o/app#8', 'held_out'],
    ])
    expect(dataset!.items.find((i) => i.metadata?.caseId === 'o/app#2')!.metadata).toEqual({
      caseId: 'o/app#2',
      repository: 'o/app',
      issue: 2,
      baseCommit: 'base2',
      checks: [{ name: 'test', command: 'pnpm test' }],
    })
    const runs = [...looptrace.runs.values()]
    expect(runs.map((r) => [r.name, r.status, r.mode])).toEqual([
      [`held-out ${'c'.repeat(40)}`, 'completed', 'external'],
      [`baseline ${baseline.commit} ${baseline.ranAt}`, 'completed', 'external'],
      [`candidate ${'c'.repeat(40)}`, 'completed', 'external'],
    ])
    const [heldOutRun, baselineRun, candidateRun] = runs
    const traceOf = (id: string) => dataset!.items.find((i) => i.metadata?.caseId === id)!.traceId
    expect(looptrace.posted.get(candidateRun!.id)).toEqual(
      [1, 2, 3, 4].map((n) => ({
        datasetItemTraceId: traceOf(`o/app#${n}`),
        passed: true,
        score: 1,
        costUsd: 1.5,
        latencyMs: 60_000 + n,
      })),
    )
    expect(looptrace.posted.get(baselineRun!.id)!.map((i) => i.datasetItemTraceId)).toEqual(
      [1, 2, 3, 4].map((n) => traceOf(`o/app#${n}`)),
    )
    expect(looptrace.posted.get(heldOutRun!.id)!.map((i) => i.datasetItemTraceId).sort()).toEqual(
      [7, 8].map((n) => traceOf(`o/app#${n}`)).sort(),
    )
    expect(looptrace.comparisons).toEqual([
      `?baseline=${baselineRun!.id}&candidate=${candidateRun!.id}&passRateMargin=0.2`,
    ])
    expect(first.checked).toMatchObject({ ok: true, reasons: [], recorded: true })
    expect(first.records[0]!.looptrace).toEqual({
      status: 'reached',
      datasetId: dataset!.id,
      datasetVersion: 7,
      baselineRunId: baselineRun!.id,
      candidateRunId: candidateRun!.id,
      heldOut: {
        runId: heldOutRun!.id,
        seed: 'feed',
        count: 2,
        traceIds: (heldOutRun!.heldOut as { itemTraceIds: string[] }).itemTraceIds,
      },
      unposted: [],
      passRate: {
        method: 'agresti_min_wald',
        n: 4,
        difference: 0,
        standardError: 0.12,
        interval: { lower: -0.3, upper: 0.25 },
        minimumDetectableEffect: 0.35,
        margin: 0.2,
        verdict: 'non_inferior',
      },
      cost: { baselineMean: 1.5, candidateMean: 1.8, difference: 0.3, interval: { lower: 0.1, upper: 0.5 } },
      latency: {
        baselineMean: 60_000,
        candidateMean: 54_000,
        difference: -6_000,
        interval: { lower: -9_000, upper: -3_000 },
      },
    } satisfies LooptraceRecord)

    // The next check of the same cases adds no item and reuses the baseline's run: new runs are its draw and its own.
    const second = await check({ send: looptrace.send as typeof fetch })
    expect(dataset!.items).toHaveLength(6)
    expect([...looptrace.runs.values()].map((r) => r.name)).toEqual([
      `held-out ${'c'.repeat(40)}`,
      `baseline ${baseline.commit} ${baseline.ranAt}`,
      `candidate ${'c'.repeat(40)}`,
      `held-out ${'c'.repeat(40)}`,
      `candidate ${'c'.repeat(40)}`,
    ])
    expect(second.records[0]!.looptrace).toMatchObject({ status: 'reached', baselineRunId: baselineRun!.id })
  })

  it('refuses a candidate the paired verdict calls inferior, naming the verdict', async () => {
    const looptrace = stubLooptrace('inferior')
    const { checked, records } = await check({ send: looptrace.send as typeof fetch })
    expect(checked.ok).toBe(false)
    expect(checked.reasons).toEqual([
      "LoopTrace's paired comparison calls the candidate inferior on the pass rate: a difference of -40 points, 95% interval -70 to -10 points, against a margin of 20 points (minimum detectable effect 35 points, 4 paired cases)",
    ])
    expect(checked).toMatchObject({ recorded: false, looptrace: { status: 'reached', passRate: { verdict: 'inferior' } } })
    expect(records).toEqual([])
  })

  it('leaves the gate as it is when LoopTrace is unreachable, and records that it was not reached', async () => {
    const today = await check({ paired: false })
    const unreachable = async () => {
      throw new TypeError('fetch failed')
    }
    const { checked, records } = await check({ send: unreachable as typeof fetch })
    expect({ ...checked, looptrace: undefined }).toEqual({ ...today.checked, looptrace: undefined })
    expect(checked).toMatchObject({ ok: true, reasons: [], recorded: true })
    expect(records[0]!.looptrace).toEqual({
      status: 'unreached',
      reason: 'LoopTrace did not answer POST /datasets: TypeError: fetch failed',
    })
    expect({ ...records[0], looptrace: undefined, completedAt: undefined }).toEqual({
      ...today.records[0],
      looptrace: undefined,
      completedAt: undefined,
    })
  })

  it('records that LoopTrace was not reached when tracing is off, and calls nothing', async () => {
    let calls = 0
    const counting = async () => {
      calls++
      return new Response('{}')
    }
    const { checked, records } = await check({ env: {}, send: counting as typeof fetch })
    expect(calls).toBe(0)
    expect(checked).toMatchObject({ ok: true, recorded: true })
    expect(records[0]!.looptrace).toEqual({
      status: 'unreached',
      reason: 'tracing is off: FACTORY_TRACE_BASE_URL is not set',
    })
  })

  it('records an answer LoopTrace refused as not reached, without refusing the candidate', async () => {
    const looptrace = stubLooptrace()
    const refusing = async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith('/finish') ? new Response('{"code":"RUN_NOT_FOUND"}', { status: 404 }) : looptrace.send(input, init)
    const { checked, records } = await check({ send: refusing as typeof fetch })
    expect(checked).toMatchObject({ ok: true, reasons: [], recorded: true })
    expect(records[0]!.looptrace).toMatchObject({ status: 'unreached', reason: expect.stringMatching(/^LoopTrace answered 404 RUN_NOT_FOUND to POST \/experiment-runs\/[^/]+\/finish$/) })
  })

  it('does not refuse an inconclusive verdict, and the thresholds of today still apply', async () => {
    const looptrace = stubLooptrace('inconclusive')
    const clean = await check({ send: looptrace.send as typeof fetch })
    expect(clean.checked).toMatchObject({ ok: true, reasons: [], looptrace: { passRate: { verdict: 'inconclusive' } } })

    const regressed = quickRun({ results: [result(1), result(2), result(3), result(4, false)] })
    const today = await check({ run: regressed, paired: false })
    const { checked } = await check({ run: regressed, send: stubLooptrace('inconclusive').send as typeof fetch })
    expect(today.checked.ok).toBe(false)
    expect(checked.ok).toBe(false)
    expect(checked.reasons).toEqual(today.checked.reasons)
  })

  it('posts repeat evidence in the candidate item, one paired observation per case, its first run (#2051)', async () => {
    const looptrace = stubLooptrace()
    const runs = [false, true, true].map((passed, i) => ({
      passed,
      reason: `${passed ? 'approved' : 'made no change'} (run ${i + 1})`,
      costUsd: 1.5,
      durationMs: 60_000 + i,
    }))
    const recovered = { ...result(2), repeated: { planned: 3, runs } }
    const { checked } = await check({
      send: looptrace.send as typeof fetch,
      run: quickRun({ results: [result(1), recovered, result(3), result(4)] }),
    })

    const candidate = [...looptrace.runs.values()].find((r) => String(r.name).startsWith('candidate'))!
    const posted = looptrace.posted.get(candidate.id)!
    expect(posted).toHaveLength(4)
    const item = posted[1]! as { passed: boolean; score: number; output: string }
    expect(item).toMatchObject({ passed: false, score: 0 })
    expect(JSON.parse(item.output)).toEqual({ repeats: { planned: 3, majorityPassed: true, runs } })
    expect(posted.filter((p) => 'output' in p)).toHaveLength(1)
    // The held-out run keeps its own results and no repeat.
    const heldOut = [...looptrace.runs.values()].find((r) => String(r.name).startsWith('held-out'))!
    expect(looptrace.posted.get(heldOut.id)!.some((p) => 'output' in p)).toBe(false)
    expect(checked).toMatchObject({ ok: true, repeats: [{ id: 'o/app#2', planned: 3, runs }] })
  })

  it('redacts and cuts the reasons of repeated runs before they leave for LoopTrace (#2051)', async () => {
    const looptrace = stubLooptrace()
    // Put together at run time, so the source holds no literal a secret scanner reads as a token.
    const token = ['ghs', 'abcdefghijklmnopqrstuvwxyz0123'].join('_')
    const runs = [
      { passed: false, reason: `made no change: the agent said to use ${token}`, costUsd: 1.5, durationMs: 1 },
      { passed: true, reason: 'x'.repeat(100_000), costUsd: 1.5, durationMs: 1 },
      { passed: true, reason: 'approved', costUsd: 1.5, durationMs: 1 },
    ]
    await check({
      send: looptrace.send as typeof fetch,
      run: quickRun({ results: [result(1), { ...result(2), repeated: { planned: 3, runs } }, result(3), result(4)] }),
    })

    const candidate = [...looptrace.runs.values()].find((r) => String(r.name).startsWith('candidate'))!
    const output = (looptrace.posted.get(candidate.id)![1] as { output: string }).output
    expect(output).not.toContain(token)
    const sent = JSON.parse(output).repeats.runs as { reason: string }[]
    expect(sent[0]!.reason).toBe('made no change: the agent said to use [redacted]')
    expect(Buffer.byteLength(sent[1]!.reason)).toBeLessThanOrEqual(300)
    expect(sent[2]!.reason).toBe('approved')
  })

  it('posts no result a case the environment failed, since it measured nothing', async () => {
    const looptrace = stubLooptrace()
    const failed = { ...result(3, false), cause: 'environment' as const, reason: 'sandbox died' }
    await check({ send: looptrace.send as typeof fetch, run: quickRun({ results: [result(1), result(2), failed, result(4)] }) })
    const candidate = [...looptrace.runs.values()].find((r) => String(r.name).startsWith('candidate'))!
    expect(looptrace.posted.get(candidate.id)).toHaveLength(3)
  })

  it('keeps the paired cost and latency beside the pass rate, and prints them without deciding the check', async () => {
    const looptrace = stubLooptrace()

    const { checked, records } = await check({ send: looptrace.send as typeof fetch })

    expect(records[0]!.looptrace).toMatchObject({
      cost: { baselineMean: 1.5, candidateMean: 1.8, difference: 0.3, interval: { lower: 0.1, upper: 0.5 } },
      latency: {
        baselineMean: 60_000,
        candidateMean: 54_000,
        difference: -6_000,
        interval: { lower: -9_000, upper: -3_000 },
      },
    })
    expect(checked.ok).toBe(true)
    expect(checked.costNotes).toContain(
      "LoopTrace's paired comparison: cost per case $1.50 in the baseline, $1.80 now (+$0.30, 95% interval +$0.10 to +$0.50)",
    )
    expect(checked.costNotes).toContain(
      "LoopTrace's paired comparison: time per case 60.0 s in the baseline, 54.0 s now (-6.0 s, 95% interval -9.0 s to -3.0 s)",
    )
  })

  it('reads the pass rate with exactly the fields the contract declares', () => {
    expect(Object.keys(passRateSchema.shape).sort()).toEqual([...TRACE_ROUTES.pairedComparison.reads.fields].sort())
  })
})

describe("the held-out draw of an evals:check is LoopTrace's (#1769)", () => {
  const pool = [7, 8, 9, 10, 11].map(caseOf)

  it('draws the held-out cases in LoopTrace by seed and posts results only for the items it drew', async () => {
    const looptrace = stubLooptrace()
    const { checked } = await check({ send: looptrace.send as typeof fetch, pool, count: 2 })

    const withDraw = looptrace.created.filter((body) => body.heldOut !== undefined)
    expect(withDraw).toHaveLength(1)
    expect(withDraw[0]!.heldOut).toEqual({ count: 2, seed: 'feed' })
    const [dataset] = [...looptrace.datasets.values()]
    expect(dataset!.items.filter((i) => i.split === 'held_out')).toHaveLength(5)

    const runs = [...looptrace.runs.values()]
    const heldOutRun = runs.find((r) => r.heldOut !== undefined)!
    const candidateRun = runs.find((r) => String(r.name).startsWith('candidate'))!
    expect(runs.filter((r) => r.heldOut !== undefined)).toHaveLength(1)
    expect(candidateRun.heldOut).toBeUndefined()
    const drawn = (heldOutRun.heldOut as { itemTraceIds: string[] }).itemTraceIds
    expect(drawn).toHaveLength(2)
    expect(looptrace.posted.get(heldOutRun.id)!.map((i) => i.datasetItemTraceId).sort()).toEqual([...drawn].sort())

    // The candidate's run holds the fixed cases only: no held-out item of the dataset.
    const heldOutItems = new Set(dataset!.items.filter((i) => i.split === 'held_out').map((i) => i.traceId))
    const candidateItems = looptrace.posted.get(candidateRun.id)!.map((i) => String(i.datasetItemTraceId))
    expect(candidateItems).toHaveLength(4)
    expect(candidateItems.filter((id) => heldOutItems.has(id))).toEqual([])

    // The cases the check ran are exactly those the drawn items hold.
    const caseOfTrace = (id: string) => dataset!.items.find((i) => i.traceId === id)!.metadata!.caseId
    expect([...checked.heldOut!.ids].sort()).toEqual(drawn.map(caseOfTrace).sort())
    expect(checked).toMatchObject({ ok: true, recorded: true })
  })

  it('keeps the paired comparison of the fixed cases when LoopTrace refuses the held-out draw, and records why', async () => {
    const looptrace = stubLooptrace()
    const { checked, records } = await check({ send: looptrace.send as typeof fetch, count: 3 })
    // A draw LoopTrace refused leaves the fixed cases' comparison, and the refusal of an inferior candidate, as it is.
    expect(records[0]!.looptrace).toMatchObject({
      status: 'reached',
      heldOutUnreached: 'LoopTrace answered 409 NOT_ENOUGH_HELD_OUT to POST /experiment-runs',
      passRate: { verdict: 'non_inferior' },
    })
    expect(records[0]!.looptrace).not.toHaveProperty('heldOut')
    expect(looptrace.comparisons).toHaveLength(1)
    // The factory drew by its own seed, as when LoopTrace cannot be reached, and its own held-out rule still reads them.
    expect(records[0]!.heldOut).toEqual({ seed: 'feed', ids: ['o/app#7', 'o/app#8'] })
    expect(checked.ok).toBe(true)
  })

  it('still refuses an inferior candidate when LoopTrace refused the held-out draw', async () => {
    const looptrace = stubLooptrace('inferior')
    const { checked } = await check({ send: looptrace.send as typeof fetch, count: 3 })
    expect(checked.ok).toBe(false)
    expect(checked.reasons.join('\n')).toContain('calls the candidate inferior')
  })

  it("names the held-out run and LoopTrace's seed on the receipt, beside the paired runs", async () => {
    const looptrace = stubLooptrace()
    const { records } = await check({ send: looptrace.send as typeof fetch, pool, count: 3 })
    const runs = [...looptrace.runs.values()]
    const heldOutRun = runs.find((r) => r.heldOut !== undefined)!
    const recorded = heldOutRun.heldOut as { seed: string; count: number; itemTraceIds: string[] }
    expect(records[0]!.looptrace).toMatchObject({
      status: 'reached',
      baselineRunId: runs.find((r) => String(r.name).startsWith('baseline'))!.id,
      candidateRunId: runs.find((r) => String(r.name).startsWith('candidate'))!.id,
      heldOut: { runId: heldOutRun.id, seed: recorded.seed, count: 3, traceIds: recorded.itemTraceIds },
    })
    expect(records[0]!.heldOut!.seed).toBe(recorded.seed)
    expect(records[0]!.heldOut!.ids).toHaveLength(3)
  })

  it('still refuses on the held-out drop when LoopTrace drew the cases, with the reason of today', async () => {
    const drawnCheck = await check({ send: stubLooptrace().send as typeof fetch, pool, count: 2, heldOutPassed: false })
    expect(drawnCheck.checked.ok).toBe(false)
    const ids = drawnCheck.checked.heldOut!.ids
    const today = await check({
      paired: false,
      run: quickRun({ heldOut: { seed: 'feed', ids, results: ids.map((id) => result(Number(id.split('#')[1]), false)) } }),
    })
    expect(today.checked.ok).toBe(false)
    expect(drawnCheck.checked.reasons).toEqual(today.checked.reasons)
    expect(drawnCheck.checked.reasons.some((r) => r.startsWith('the held-out cases (seed feed:'))).toBe(true)
    expect(drawnCheck.records).toEqual([])
  })

  it('names a drawn item no case of the pool holds as missing, and runs only the cases LoopTrace drew', () => {
    const drawn: HeldOutDraw = {
      status: 'reached',
      datasetId: 'ds',
      datasetVersion: 3,
      runId: 'run-h',
      seed: '42',
      count: 2,
      drawn: [
        { traceId: 't-9', caseId: 'o/app#9', baseCommit: 'base9' },
        { traceId: 't-old', caseId: 'o/app#7', baseCommit: 'older' },
      ],
    }
    expect(heldOutChoice(drawn, pool, 2, 'feed')).toEqual({
      seed: '42',
      ids: ['o/app#9', 'o/app#7'],
      cases: [pool[2]],
      missing: ['o/app#7'],
    })
    expect(heldOutChoice({ status: 'unreached', reason: 'down' }, pool, 2, 'feed')).toEqual({
      seed: 'feed',
      ids: ['o/app#7', 'o/app#8'],
      cases: [pool[0], pool[1]],
      missing: [],
    })
  })
})

describe('the dataset holds only the cases the suite has (#1896)', () => {
  const caseIds = (looptrace: ReturnType<typeof stubLooptrace>, split: string) =>
    [...looptrace.datasets.values()][0]!.items
      .filter((i) => i.split === split)
      .map((i) => String(i.metadata?.caseId))
      .sort()

  it('deletes the item of a case taken out of evals/cases.json, which a check without the suite keeps', async () => {
    const looptrace = stubLooptrace()
    const send = looptrace.send as typeof fetch
    await check({ send, suite: fixed })
    const remaining = fixed.slice(0, 3)
    // Today's behaviour: o/app#4 is out of cases.json, and a check not given the suite keeps its item.
    await check({ send, fixed: remaining })
    expect(caseIds(looptrace, 'fixed')).toEqual(['o/app#1', 'o/app#2', 'o/app#3', 'o/app#4'])
    expect(looptrace.deleted).toEqual([])

    const next = await check({ send, fixed: remaining, suite: remaining })
    expect(caseIds(looptrace, 'fixed')).toEqual(['o/app#1', 'o/app#2', 'o/app#3'])
    expect(looptrace.deleted).toHaveLength(1)
    expect(next.checked.looptrace?.status).toBe('reached')
    // A check of the same suite deletes nothing more.
    await check({ send, fixed: remaining, suite: remaining })
    expect(looptrace.deleted).toHaveLength(1)
  })

  it('deletes the held-out item of a case that became a case of the suite, so it is never drawn as held out', async () => {
    const looptrace = stubLooptrace()
    const send = looptrace.send as typeof fetch
    await check({ send, suite: fixed, pool: [7, 8].map(caseOf), count: 2 })
    const suite = [...fixed, caseOf(7)]
    const next = await check({ send, fixed: suite, suite, pool: [8, 9].map(caseOf), count: 2 })
    expect(caseIds(looptrace, 'held_out')).toEqual(['o/app#8', 'o/app#9'])
    expect(caseIds(looptrace, 'fixed')).toContain('o/app#7')
    expect(next.checked.heldOut!.ids.sort()).toEqual(['o/app#8', 'o/app#9'])
  })

  it('fails a check whose draw names a case the suite does not have, with its id', async () => {
    const looptrace = stubLooptrace()
    const send = looptrace.send as typeof fetch
    await check({ send, suite: fixed, pool: [7, 8].map(caseOf), count: 2 })
    // o/app#7 is no case of this check any more, and its item is still in split `held_out`: LoopTrace draws it.
    const next = await check({ send, suite: fixed, pool: [8, 9].map(caseOf), count: 3 })
    expect(next.checked.heldOut!.ids.sort()).toEqual(['o/app#7', 'o/app#8', 'o/app#9'])
    // Before #1896 it was only unmeasured, and the check passed.
    expect(next.checked.heldOut!.unmeasured).toEqual(['o/app#7'])
    expect(next.checked.ok).toBe(false)
    expect(next.checked.reasons).toContain('the held-out draw named 1 case(s) the suite does not have: o/app#7')
    expect(next.records).toEqual([])
  })

  it('goes on when LoopTrace refuses the delete, and logs it', async () => {
    const looptrace = stubLooptrace('non_inferior', 0.35, { refuseDelete: true })
    const send = looptrace.send as typeof fetch
    await check({ send, suite: fixed })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const remaining = fixed.slice(0, 3)
      const next = await check({ send, fixed: remaining, suite: remaining })
      expect(next.checked.looptrace?.status).toBe('reached')
      expect(caseIds(looptrace, 'fixed')).toEqual(['o/app#1', 'o/app#2', 'o/app#3', 'o/app#4'])
      const events = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as { event: string; reason: string })
      // The draw and the experiment each try it once.
      const refused = expect.objectContaining({
        event: 'eval_looptrace_prune_failed',
        reason: expect.stringContaining('403 FORBIDDEN'),
      })
      expect(events).toEqual([refused, refused])
    } finally {
      warn.mockRestore()
    }
  })

  it('sends no delete without FACTORY_TRACE_DELETE_TOKEN, logs it by name and goes on (#1925)', async () => {
    const looptrace = stubLooptrace()
    const methods: string[] = []
    const send = ((input: string | URL | Request, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET')
      return looptrace.send(input, init)
    }) as typeof fetch
    await check({ send, suite: fixed })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const remaining = fixed.slice(0, 3)
      const mainOnly = { FACTORY_TRACE_BASE_URL: BASE, FACTORY_TRACE_TOKEN: TOKEN }
      const next = await check({ send, env: mainOnly, fixed: remaining, suite: remaining })
      expect(next.checked.looptrace?.status).toBe('reached')
      expect(methods).not.toContain('DELETE')
      expect(looptrace.deleted).toEqual([])
      expect(caseIds(looptrace, 'fixed')).toEqual(['o/app#1', 'o/app#2', 'o/app#3', 'o/app#4'])
      const events = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as { event: string; reason: string })
      const skipped = expect.objectContaining({
        event: 'eval_looptrace_prune_failed',
        reason: expect.stringContaining('FACTORY_TRACE_DELETE_TOKEN'),
      })
      expect(events).toEqual([skipped, skipped])
    } finally {
      warn.mockRestore()
    }
  })

  it('sends a delete with the delete key and every other call with the main key (#1925)', async () => {
    const looptrace = stubLooptrace()
    const keys: string[] = []
    const send = ((input: string | URL | Request, init?: RequestInit) => {
      keys.push(`${init?.method ?? 'GET'} ${new Headers(init?.headers).get('authorization')}`)
      return looptrace.send(input, init)
    }) as typeof fetch
    await check({ send, suite: fixed })
    const remaining = fixed.slice(0, 3)
    await check({ send, fixed: remaining, suite: remaining })
    expect(looptrace.deleted).toHaveLength(1)
    expect(new Set(keys)).toEqual(
      new Set([
        `GET Bearer ${TOKEN}`,
        `POST Bearer ${TOKEN}`,
        `DELETE Bearer ${DELETE_TOKEN}`,
      ]),
    )
  })
})

/** A comparison LoopTrace answered, with the pass rate of the check of #1686 on production unless told otherwise. */
const reached = (over: Partial<PassRateComparison> = {}): LooptraceRecord => ({
  status: 'reached',
  datasetId: 'ds-1',
  datasetVersion: 27,
  baselineRunId: 'run-1',
  candidateRunId: 'run-2',
  unposted: [],
  passRate: {
    method: 'agresti_min_wald',
    n: 4,
    difference: 0,
    standardError: 0.1667,
    interval: { lower: -0.3267, upper: 0.3267 },
    minimumDetectableEffect: 0.4669,
    margin: 0.2,
    verdict: 'inconclusive',
    ...over,
  },
})

describe('the power of the paired comparison (#1704)', () => {
  it('calls a comparison whose minimum detectable effect is above its margin underpowered, with the numbers', () => {
    // Arrange
    const record = reached()

    // Act
    const note = underpowered(record)

    // Assert
    expect(note).toBe(
      "LoopTrace's paired comparison is underpowered: its minimum detectable effect is 47 points, above the margin of 20 points, " +
        'so 4 paired cases cannot show a drop the margin guards against (verdict inconclusive)',
    )
  })

  it('finds a comparison whose minimum detectable effect is at its margin powered', () => {
    // Arrange
    const record = reached({ minimumDetectableEffect: 0.2 })

    // Act
    const note = underpowered(record)

    // Assert
    expect(note).toBeUndefined()
  })

  it('calls an inconclusive comparison with no minimum detectable effect underpowered', () => {
    // Arrange
    const record = reached({ minimumDetectableEffect: null })

    // Act
    const note = underpowered(record)

    // Assert
    expect(note).toMatch(/^LoopTrace's paired comparison is underpowered: its minimum detectable effect is unknown/)
  })

  it('says nothing of power when LoopTrace was not reached', () => {
    // Arrange
    const record: LooptraceRecord = { status: 'unreached', reason: 'tracing is off' }

    // Act
    const note = underpowered(record)

    // Assert
    expect(note).toBeUndefined()
  })

  it('leaves an inferior verdict to its refusal, which names the minimum detectable effect already', () => {
    // Arrange
    const record = reached({ verdict: 'inferior', difference: -0.5 })

    // Act
    const note = underpowered(record)

    // Assert
    expect(note).toBeUndefined()
  })

  it('counts an inconclusive, underpowered comparison as not measured', () => {
    // Arrange
    const record = reached()

    // Act
    const reason = pairedUnmeasured(record)

    // Assert
    expect(reason).toBe(underpowered(record))
  })

  it('counts an underpowered comparison that showed the candidate non-inferior as measured', () => {
    // Arrange
    const record = reached({ verdict: 'non_inferior' })

    // Act
    const reason = pairedUnmeasured(record)

    // Assert
    expect(reason).toBeUndefined()
  })
})

describe('an underpowered evals:check (#1704)', () => {
  it('records no pass when the mode requires power, and still passes the check itself', async () => {
    // Arrange
    const looptrace = stubLooptrace('inconclusive', 0.47)

    // Act
    const { checked, records } = await check({ send: looptrace.send as typeof fetch, requirePairedPower: true })

    // Assert
    expect(records).toEqual([])
    expect(checked).toMatchObject({
      ok: true,
      reasons: [],
      recorded: false,
      notRecorded: expect.stringMatching(/^LoopTrace's paired comparison is underpowered: /),
    })
  })

  it('records the pass as today when the mode does not require power, and reports the missing power', async () => {
    // Arrange
    const looptrace = stubLooptrace('inconclusive', 0.47)

    // Act
    const { checked, records } = await check({ send: looptrace.send as typeof fetch })

    // Assert
    expect(records).toHaveLength(1)
    expect(checked).toMatchObject({
      ok: true,
      recorded: true,
      underpowered: expect.stringMatching(/^LoopTrace's paired comparison is underpowered: /),
    })
  })

  it('records the pass of an inconclusive comparison that has the power, when the mode requires it', async () => {
    // Arrange
    const looptrace = stubLooptrace('inconclusive', 0.18)

    // Act
    const { checked, records } = await check({ send: looptrace.send as typeof fetch, requirePairedPower: true })

    // Assert
    expect(records).toHaveLength(1)
    expect(checked).toMatchObject({ ok: true, recorded: true })
    expect(checked).not.toHaveProperty('underpowered')
  })

  it('records the pass as today when LoopTrace was not reached, even when the mode requires power', async () => {
    // Arrange
    const env = {}

    // Act
    const { checked, records } = await check({ env, requirePairedPower: true })

    // Assert
    expect(records).toHaveLength(1)
    expect(checked).toMatchObject({ ok: true, recorded: true, looptrace: { status: 'unreached' } })
  })

  it('still refuses an inferior candidate when the mode requires power', async () => {
    // Arrange
    const looptrace = stubLooptrace('inferior', 0.47)

    // Act
    const { checked, records } = await check({ send: looptrace.send as typeof fetch, requirePairedPower: true })

    // Assert
    expect(records).toEqual([])
    expect(checked.ok).toBe(false)
    expect(checked.reasons).toEqual([expect.stringMatching(/calls the candidate inferior on the pass rate/)])
  })
})
