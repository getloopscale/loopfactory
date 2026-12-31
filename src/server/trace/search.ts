import { inArray } from 'drizzle-orm'
import { z } from 'zod'

import type { Database } from '../db'
import { agentRun, task } from '../db/schema'
import type { HistoryReport, HistoryResult } from '../../shared/panel'

import {
  BASE_VARIABLE,
  traceBase,
  traceHeaders,
  traceUrl,
  TRACE_ROUTES,
  type TraceEnv,
} from './contract'
import { passSpanName, sessionOf, traceIdOf } from './spans'

export const PAGE_SIZE = 20

export type HistoryQuery = {
  q: string
  repository?: string
  role?: string
  from?: string
  to?: string
  /** 1-based. */
  page: number
}

/** Looptrace did not answer, or its answer is not what the panel reads. The route answers 502 for it. */
export class TraceUnavailable extends Error {}

/**
 * One trace of LoopTrace's `GET /v1/traces` answer, as `trace-list.ts` gives it at loop-trace `f83fa740`, with only
 * the fields `TRACE_ROUTES.list` declares. `startTimeUnixNano` is a string of nanoseconds. Other fields are
 * ignored; an answer that does not match is rejected whole.
 */
export const listItemSchema = z.object({
  traceId: z.string(),
  sessionId: z.string().nullish(),
  startTimeUnixNano: z.string().regex(/^\d+$/).nullish(),
  costUsd: z.number().nullish(),
  inputPreview: z.string().nullish(),
  outputPreview: z.string().nullish(),
})
const answerSchema = z.object({ traces: z.array(listItemSchema) })
type Trace = z.infer<typeof listItemSchema>

export type TaskFacts = {
  taskId: number
  issueNumber: number
  displayIdentifier: string | null
  title: string
  repository: string
  runs: { id: number; role: string; attempt: number; costUsd: number | null; at: string }[]
}

export type LookupTasks = (ids: number[]) => Promise<Map<number, TaskFacts>>

export const lookupTasks =
  (db: Database): LookupTasks =>
  async (ids) => {
    const facts = new Map<number, TaskFacts>()
    if (ids.length === 0) return facts
    const tasks = await db.select().from(task).where(inArray(task.id, ids))
    for (const t of tasks) {
      facts.set(t.id, {
        taskId: t.id,
        issueNumber: t.issueNumber,
        displayIdentifier: t.displayIdentifier,
        title: t.issueTitle,
        repository: t.repository,
        runs: [],
      })
    }
    const runs = await db.select().from(agentRun).where(inArray(agentRun.taskId, ids))
    for (const r of runs) {
      facts.get(r.taskId!)?.runs.push({
        id: r.id,
        role: r.role,
        attempt: r.attempt,
        costUsd: r.costUsd,
        at: r.at.toISOString(),
      })
    }
    return facts
  }

const taskOf = (session: string | null | undefined): number | undefined => {
  const match = /^task:(\d+)$/.exec(session ?? '')
  return match ? Number(match[1]) : undefined
}

/**
 * LoopTrace's `span_query` for the repository and role filters: `attr:factory.repository=<repo>` matches the
 * attribute every pass span carries, `name:"<role> pass"` the pass span's name. Empty with neither filter.
 */
export const spanQuery = (query: Pick<HistoryQuery, 'repository' | 'role'>): string =>
  [
    query.repository ? `attr:factory.repository=${query.repository}` : '',
    query.role ? `name:"${passSpanName(query.role)}"` : '',
  ]
    .filter(Boolean)
    .join(' ')

async function readPage(
  base: string,
  query: HistoryQuery,
  offset: number,
  env: TraceEnv,
  send: typeof fetch,
): Promise<Trace[]> {
  // Only these fields ever reach Looptrace.
  const params = new URLSearchParams({
    q: query.q,
    limit: String(PAGE_SIZE),
    offset: String(offset),
  })
  const filter = spanQuery(query)
  if (filter) params.set('span_query', filter)
  if (query.from) params.set('from', query.from)
  if (query.to) params.set('to', query.to)
  let response: Response
  try {
    response = await send(`${traceUrl(base, TRACE_ROUTES.list)}?${params}`, {
      method: TRACE_ROUTES.list.method,
      headers: traceHeaders(env, TRACE_ROUTES.list),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new TraceUnavailable(`Looptrace did not answer: ${String(error)}`)
  }
  if (!response.ok) throw new TraceUnavailable(`Looptrace answered ${response.status}`)
  const parsed = answerSchema.safeParse(await response.json().catch(() => undefined))
  if (!parsed.success)
    throw new TraceUnavailable('Looptrace answered something the panel cannot read')
  return parsed.data.traces
}

/** The console's address, `FACTORY_TRACE_UI_URL` without its trailing slashes, or null when it is not set. */
const consoleUi = (env: TraceEnv): string | null => {
  const ui = env.FACTORY_TRACE_UI_URL?.trim()
  return ui ? ui.replace(/\/+$/, '') : null
}

/** The console page of a trace, under `FACTORY_TRACE_UI_URL` (the console's address). */
const traceLink = (id: string, env: TraceEnv): string | null => {
  const ui = consoleUi(env)
  return ui ? `${ui}/observability/traces?trace=${encodeURIComponent(id)}` : null
}

/**
 * The console page of a task's session (`task:<id>`, the `session.id` of every span of its passes), under
 * `FACTORY_TRACE_UI_URL`; null when it is not set (#1898).
 */
export const sessionLink = (taskId: number, env: TraceEnv = process.env): string | null => {
  const ui = consoleUi(env)
  return ui ? `${ui}/observability/sessions?session=${encodeURIComponent(sessionOf(taskId))}` : null
}

/** An ISO time from a string of nanoseconds since the epoch. */
const isoOfNanos = (nanos: string): string =>
  new Date(Number(BigInt(nanos) / 1_000_000n)).toISOString()

/**
 * Searches Looptrace for the passes whose content matches, in its order, as the tasks they belong to. A trace
 * whose session names no known task is dropped. One page is one Looptrace page. The repository and role filters
 * go to Looptrace as `span_query`, so it pages over matching traces only; they apply again after it answers, so a
 * Looptrace that ignores them gives a short page rather than passes of another repository or role.
 */
export async function searchHistory(
  query: HistoryQuery,
  lookup: LookupTasks,
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): Promise<HistoryReport> {
  const base = traceBase(env)
  if (!base) return { enabled: false, variable: BASE_VARIABLE }
  const results: HistoryResult[] = []
  const traces = await readPage(base, query, (query.page - 1) * PAGE_SIZE, env, send)
  {
    const facts = await lookup(
      [...new Set(traces.map((t) => taskOf(t.sessionId)))].filter(
        (id): id is number => id !== undefined,
      ),
    )
    for (const trace of traces) {
      const found = facts.get(taskOf(trace.sessionId) ?? -1)
      if (!found) continue
      if (query.repository && found.repository !== query.repository) continue
      const run = found.runs.find((r) => traceIdOf(r.id) === trace.traceId)
      if (query.role && run?.role !== query.role) continue
      results.push({
        taskId: found.taskId,
        issueNumber: found.issueNumber,
        displayIdentifier: found.displayIdentifier,
        title: found.title,
        repository: found.repository,
        runId: run?.id ?? null,
        role: run?.role ?? null,
        attempt: run?.attempt ?? null,
        at: trace.startTimeUnixNano ? isoOfNanos(trace.startTimeUnixNano) : (run?.at ?? null),
        costUsd: trace.costUsd ?? run?.costUsd ?? null,
        inputPreview: trace.inputPreview ?? '',
        outputPreview: trace.outputPreview ?? '',
        traceUrl: traceLink(trace.traceId, env),
      })
    }
  }
  const hasMore = traces.length === PAGE_SIZE
  return { enabled: true, results, page: query.page, hasMore }
}

/** The most passes an assistant is given for one search. */
export const SEARCH_LIMIT = 10

/** At most `SEARCH_LIMIT` passes, whatever Looptrace lists, for the assistants' `history_search`. */
export async function searchPasses(
  query: Omit<HistoryQuery, 'page'>,
  lookup: LookupTasks,
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): Promise<HistoryReport> {
  const report = await searchHistory({ ...query, page: 1 }, lookup, env, send)
  return report.enabled ? { ...report, results: report.results.slice(0, SEARCH_LIMIT) } : report
}

/** A node of the span tree `GET /v1/traces/:id` answers: the fields `TRACE_ROUTES.detail` declares. */
export type TraceNode = {
  name: string
  inputValue?: string
  outputValue?: string
  attributes?: Record<string, unknown>
  children: TraceNode[]
}

/** The fields of a span-tree node the factory reads; `looptrace-openapi.test.ts` holds them to the contract. */
export const traceNodeShape = {
  name: z.string(),
  inputValue: z.string().optional(),
  outputValue: z.string().optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  children: z.array(z.lazy(() => nodeSchema)),
}

const nodeSchema: z.ZodType<TraceNode> = z.object(traceNodeShape)

/**
 * The span tree of one trace, or undefined when search is off or LoopTrace does not have it. Reads only. An
 * answer that is not a span tree throws `TraceUnavailable`.
 */
export async function fetchTrace(
  traceId: string,
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): Promise<TraceNode | undefined> {
  const base = traceBase(env)
  if (!base) return undefined
  const response = await send(traceUrl(base, TRACE_ROUTES.detail, { traceId }), {
    method: TRACE_ROUTES.detail.method,
    headers: traceHeaders(env, TRACE_ROUTES.detail),
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`the trace endpoint answered ${response.status}`)
  const parsed = nodeSchema.safeParse(await response.json().catch(() => undefined))
  if (!parsed.success)
    throw new TraceUnavailable('Looptrace answered something that is not a span tree')
  return parsed.data
}
