/**
 * The judges' side of LoopTrace (#1670): one evaluator per judge (#1706), which holds the verdicts the factory sends
 * as `eval.<evaluator>.label`, and its calibration against the scorer's own truth on each pass (`truth.ts`). Reached
 * only through the console contract (`contract.ts`). LoopTrace calibrates an evaluator by id, so each judge gets one,
 * a `rule` evaluator that is off and never runs on its own: LoopTrace's evaluators are `rule`, `llm_judge`, `metric`
 * or `decisions`, and a `rule` calls no model. Creating it is idempotent, since LoopTrace upserts an evaluator by name.
 */

import { createHash } from 'node:crypto'

import { z } from 'zod'

import { traceBase, traceHeaders, traceUrl, TRACE_ROUTES, type TraceEnv } from './contract'
import { passSpanName } from './spans'

/** The names LoopTrace accepts for an evaluator (`EvaluatorRecord.name`); none holds a dot, which `eval.<name>.*` needs. */
export const EVALUATOR_NAME = /^[a-z0-9_-]{1,64}$/

/** A judge as the factory tells one from another: the model and the hash of its instructions. */
export type JudgeIdentity = { judgeModel: string; fingerprint: string }

/**
 * The evaluator that holds one judge's verdicts (#1706): the scorer and the first 8 hex digits of a hash of the model
 * and the instructions. LoopTrace pairs a calibration's verdicts with its evaluator by name, so verdicts of every
 * judge of a scorer under one name could only be told apart by when their passes started, and a backfill judges old
 * passes. A model name may hold characters LoopTrace refuses, so it goes into the hash, never into the name.
 */
export function judgeEvaluatorName(scorer: string, judge: JudgeIdentity): string {
  const digest = createHash('sha256')
    .update(`${judge.judgeModel}\n${judge.fingerprint}`)
    .digest('hex')
  const name = `${scorer}_${digest.slice(0, 8)}`
  if (!EVALUATOR_NAME.test(name)) {
    throw new Error(
      `the evaluator name ${name} is not one LoopTrace accepts (${EVALUATOR_NAME.source})`,
    )
  }
  return name
}

/** What sets a native evaluator's name apart from the exported one's (#1744). */
const NATIVE = '_native_'

/**
 * The evaluator LoopTrace runs by itself for a judge (#1744), beside the one that holds the verdicts the factory
 * sends: the scorer, `_native_` and the same hash as `judgeEvaluatorName`, so it changes when the judge does.
 */
export function nativeEvaluatorName(scorer: string, judge: JudgeIdentity): string {
  const exported = judgeEvaluatorName(scorer, judge)
  const name = `${scorer}${NATIVE}${exported.slice(scorer.length + 1)}`
  if (!EVALUATOR_NAME.test(name)) {
    throw new Error(
      `the evaluator name ${name} is not one LoopTrace accepts (${EVALUATOR_NAME.source})`,
    )
  }
  return name
}

/** Whether an evaluator is one LoopTrace runs by itself (#1744), never one that holds the factory's verdicts. */
export const isNativeEvaluatorName = (name: string | null): boolean =>
  name !== null && name.includes(NATIVE)

/**
 * The variable that names the key LoopTrace's own Decisions judge calls the API with (#1744): the name of a variable
 * set on the LoopTrace, never the key. Which one is each LoopTrace operator's choice, so it is configuration; unset,
 * or a name LoopTrace refuses, and no native evaluator is created.
 */
export const JUDGE_KEY_ENV_VARIABLE = 'FACTORY_LOOPTRACE_JUDGE_KEY_ENV'

/** The key variables LoopTrace lets an evaluator name (`apiKeyEnv` of an `EvaluatorRecord`). */
export const JUDGE_KEY_ENV = /^LOOPTRACE_JUDGE_KEY_[A-Z0-9_]{1,64}$/

/** The key variable the native evaluators name, or undefined when none is configured or LoopTrace would refuse it. */
export function judgeKeyEnv(env: TraceEnv = process.env): string | undefined {
  const name = env[JUDGE_KEY_ENV_VARIABLE]?.trim()
  return name && JUDGE_KEY_ENV.test(name) ? name : undefined
}

/** What a native `decisions` evaluator judges with: the scorer's own question, labels, band, roles and sample. */
export type NativeEvaluatorInput = {
  name: string
  /** The scorer's question, without its labels. */
  instructions: string
  /** Every label the judge may choose, the abstaining one left out. */
  choices: { value: string; description: string }[]
  /** The choices that pass. */
  passChoices: string[]
  /** A passing probability in `[min, max)` abstains. */
  abstainBand: { min: number; max: number }
  /** The variable on the LoopTrace that holds the key (`judgeKeyEnv`). */
  apiKeyEnv: string
  /** The agent roles the scorer judges: only their passes are judged. */
  roles: readonly string[]
  /** The share of the passes judged, from 0 to 1. */
  sampling: number
}

/**
 * The body of the native evaluator (#1744, loop-trace #102, #107): a `decisions` evaluator that runs on its own over
 * the pass spans of the scorer's roles (`<role> pass`, by span name: LoopTrace filters on columns, not attributes),
 * at the scorer's sample. Its config is what LoopTrace's strict `decisionsConfigSchema` takes. Nothing in it depends
 * on time, so a pass with nothing changed sends the same body and LoopTrace's upsert by name changes nothing.
 */
export const nativeEvaluatorBody = (input: NativeEvaluatorInput) => ({
  name: input.name,
  kind: 'decisions',
  config: {
    instructions: input.instructions,
    choices: input.choices.map((c) => ({ value: c.value, description: c.description })),
    passChoices: [...input.passChoices],
    abstainBand: { min: input.abstainBand.min, max: input.abstainBand.max },
    apiKeyEnv: input.apiKeyEnv,
  },
  target: '',
  enabled: true,
  autoEnabled: true,
  sampling: input.sampling,
  filter: [{ column: 'name', op: 'anyOf', value: input.roles.map(passSpanName) }],
})

/** What the factory reads of an `EvaluatorRecord`. */
export const evaluatorAnswerSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  enabled: z.boolean(),
  autoEnabled: z.boolean().optional(),
})
export type EvaluatorAnswer = z.infer<typeof evaluatorAnswerSchema>

/** What the factory reads of an `EvaluatorsListResponse` (#1885). */
export const evaluatorsListSchema = z.object({ evaluators: z.array(evaluatorAnswerSchema) })

const rate = z.number().nullable()

/** What the factory reads of a `CalibrationRecord`. */
export const calibrationAnswerSchema = z.object({
  id: z.string(),
  evaluatorId: z.string(),
  /** The model the evaluator calls, null for a rule evaluator. */
  judgeModel: z.string().nullable(),
  /** `sha256:<hex>` of the evaluator's prompt, null for a rule evaluator. */
  promptHash: z.string().nullable(),
  n: z.number().int().nonnegative(),
  abstained: z.number().int().nonnegative(),
  agreement: rate,
  kappa: rate,
  kappaStandardError: rate,
  falsePassRate: rate,
  abstentionRate: rate,
  truncated: z.boolean(),
})
export type CalibrationAnswer = z.infer<typeof calibrationAnswerSchema>

/** What the factory reads of one verdict of `EvaluationsListResponse` (loop-trace #105, #1745). */
export const evaluationAnswerSchema = z.object({
  traceId: z.string(),
  spanId: z.string(),
  label: z.string().nullable(),
  score: z.number().nullable(),
  explanation: z.string().nullable(),
  judgeModel: z.string().nullable(),
  promptHash: z.string().nullable(),
  costUsd: z.number().nullable(),
  evaluatedAt: z.string(),
})
export type EvaluationAnswer = z.infer<typeof evaluationAnswerSchema>

const evaluationsPageSchema = z.object({
  evaluations: z.array(evaluationAnswerSchema),
  nextCursor: z.string().nullable(),
})

/** The ranges LoopTrace answers a score series over (`ScoresResponse.range`). */
export const SCORE_RANGES = ['1h', '24h', '7d', '30d'] as const
export type ScoreRange = (typeof SCORE_RANGES)[number]

/** One point of a score series of `ScoresResponse` (#1893): an evaluator's verdicts over one period. */
export const scorePointSchema = z.object({
  periodStart: z.string(),
  name: z.string(),
  sampleCount: z.number().int().nonnegative(),
  avgScore: z.number().optional(),
  labels: z.record(z.string(), z.number().int().nonnegative()),
})
export type ScorePoint = z.infer<typeof scorePointSchema>

const scoresAnswerSchema = z.object({
  range: z.enum(SCORE_RANGES),
  scores: z.array(scorePointSchema),
})
export type ScoresAnswer = z.infer<typeof scoresAnswerSchema>

/** How long the page waits for the score series: it is read while the owner waits for the page. */
const SCORES_TIMEOUT_MS = 5_000

/** The most verdicts one page asks for: LoopTrace's own limit. */
export const EVALUATIONS_PAGE = 500
/** The most pages one read follows, so a pass never pages without end. */
export const EVALUATIONS_PAGES = 10

type Labels = { pass: string[]; fail: string[] }

/**
 * The body of `POST /v1/evaluators/{id}/calibrations` (`CalibrationRequestBody`, loop-trace #74). `truthResolution`
 * (loop-trace #87) says what a pass with several outcome labels pairs with; left out, LoopTrace leaves it unpaired.
 */
export type CalibrationAsk = {
  from: string
  to: string
  groundTruth: { source: 'span_evaluation'; name: string }
  mapping: Labels
  judgeLabels: Labels
  truthResolution: 'single' | 'latest' | 'worst'
}

/**
 * LoopTrace gave no answer the factory reads: down, refused the request, or answered in another shape. `status` is
 * the HTTP status of a refusal, undefined when no answer came or it could not be read.
 */
export class LoopTraceUnreached extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'LoopTraceUnreached'
  }
}

/** LoopTrace refused for its rate limit (429): ask again once `retryAfterMs` has passed (#1754). */
export class LoopTraceRateLimited extends LoopTraceUnreached {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message, 429)
    this.name = 'LoopTraceRateLimited'
  }
}

/** How long to wait when a 429 names no `Retry-After`, or one the factory cannot read. */
export const DEFAULT_RETRY_AFTER_MS = 60_000

/** `Retry-After` as milliseconds from `now`: seconds or an HTTP date, never less than zero. */
export function retryAfterMs(header: string | null, now: Date = new Date()): number {
  if (header === null || header.trim() === '') return DEFAULT_RETRY_AFTER_MS
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const at = Date.parse(header)
  return Number.isNaN(at) ? DEFAULT_RETRY_AFTER_MS : Math.max(0, at - now.getTime())
}

/** What the factory reads of a `RunResultResponse`: a run LoopTrace finished (#1754). */
export const runResultSchema = z.object({
  evaluator: z.string(),
  total: z.number().int().nonnegative(),
  written: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  truncated: z.boolean(),
})
export type RunResult = z.infer<typeof runResultSchema>

/**
 * An evaluator-run job (#1754), what LoopTrace answers a run with, to poll: its `EvaluatorRunJob` component.
 */
export const runJobSchema = z.object({
  id: z.string(),
  status: z.string(),
  // LoopTrace's `EvaluatorRunJob` carries its counts at the top (#1929); `result` is kept for a LoopTrace that
  // nests them, and is never sent by the one in production.
  total: z.number().int().nonnegative().optional(),
  scored: z.number().int().nonnegative().optional(),
  skipped: z.number().int().nonnegative().optional(),
  errors: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  errorMessage: z.string().optional(),
  result: runResultSchema.nullable().optional(),
})
export type RunJob = z.infer<typeof runJobSchema>

/** What a run request answers: the run's result, or a job to poll. */
export const runAnswerSchema = z.union([runResultSchema, runJobSchema])
export type RunAnswer = z.infer<typeof runAnswerSchema>

/** How long a run request may take: LoopTrace may judge every span of it before it answers. */
const RUN_TIMEOUT_MS = 10 * 60_000

export type LoopTraceJudges = {
  /**
   * The LoopTrace these judges are on: the host of the trace base, as `traceDestination` gives it. Each calibration
   * request is recorded under it, so a move to another LoopTrace asks there at once (#1884).
   */
  destination: string
  /** The key variable the native evaluators name (`judgeKeyEnv`); none is created without it (#1744). */
  judgeKeyEnv?: string
  /** The evaluator that holds a judge's verdicts, created or put back as the factory keeps it. */
  evaluator(name: string): Promise<EvaluatorAnswer>
  /** The evaluator LoopTrace runs by itself for a judge (#1744), created or put back as the body says. */
  nativeEvaluator(input: NativeEvaluatorInput): Promise<EvaluatorAnswer>
  /** Every evaluator LoopTrace holds (#1885). */
  listEvaluators(): Promise<EvaluatorAnswer[]>
  /** Stops an evaluator from running on its own (#1885): `autoEnabled: false`, nothing else changed. */
  stopAutoRun(evaluatorId: string): Promise<EvaluatorAnswer>
  calibrate(evaluatorId: string, ask: CalibrationAsk): Promise<CalibrationAnswer>
  /** Runs an evaluator once over the given traces (#1754); throws `LoopTraceRateLimited` on a 429. */
  run(evaluatorId: string, traceIds: readonly string[]): Promise<RunAnswer>
  /** The job a run answered with (#1754). */
  runJob(jobId: string): Promise<RunJob>
  /**
   * The verdicts an evaluator wrote over a period with one label (#1745), every page up to `EVALUATIONS_PAGES`.
   * Throws `LoopTraceUnreached` when LoopTrace gives no answer the factory reads.
   */
  evaluations(
    evaluatorId: string,
    ask: { from: Date; to: Date; label: string },
  ): Promise<EvaluationAnswer[]>
  /**
   * The score series of every evaluator over a range (#1893). Throws `LoopTraceUnreached` when LoopTrace gives no
   * answer the factory reads.
   */
  scores(range: ScoreRange): Promise<ScoresAnswer>
}

/**
 * The evaluator the factory keeps for a judge: a rule that is off, never runs on its own and judges no span, so
 * the only verdicts under its name are the ones the factory sends.
 */
export const evaluatorBody = (name: string) => ({
  name,
  kind: 'rule',
  config: { predicate: '' },
  target: '',
  enabled: false,
  autoEnabled: false,
  sampling: 0,
})

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** LoopTrace's judges under the trace base, or undefined when tracing is off. */
export function loopTraceJudges(
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): LoopTraceJudges | undefined {
  const found = traceBase(env)
  if (!found) return undefined
  const base: string = found
  async function request<T>(
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    body: unknown,
    schema: z.ZodType<T>,
    what: string,
    timeoutMs = 30_000,
  ): Promise<T> {
    let response: Response
    try {
      response = await send(url, {
        method,
        headers:
          method === 'GET'
            ? traceHeaders(env, { method })
            : { 'content-type': 'application/json', ...traceHeaders(env, { method }) },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new LoopTraceUnreached(`${what}: ${message(error)}`)
    }
    const text = await response.text()
    if (!response.ok) {
      const code = /"code"\s*:\s*"([A-Z_]+)"/.exec(text)?.[1]
      const said = `${what}: LoopTrace answered ${response.status}${code ? ` ${code}` : ''}`
      if (response.status === 429) {
        throw new LoopTraceRateLimited(said, retryAfterMs(response.headers.get('retry-after')))
      }
      throw new LoopTraceUnreached(said, response.status)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new LoopTraceUnreached(`${what}: LoopTrace answered something that is not JSON`)
    }
    const read = schema.safeParse(parsed)
    if (!read.success) {
      throw new LoopTraceUnreached(
        `${what}: LoopTrace answered in a shape the factory does not read`,
      )
    }
    return read.data
  }
  const post = <T>(url: string, body: unknown, schema: z.ZodType<T>, what: string) =>
    request('POST', url, body, schema, what)
  async function evaluations(
    evaluatorId: string,
    ask: { from: Date; to: Date; label: string },
  ): Promise<EvaluationAnswer[]> {
    const out: EvaluationAnswer[] = []
    let cursor: string | null = null
    for (let page = 0; page < EVALUATIONS_PAGES; page++) {
      const query = new URLSearchParams({
        from: ask.from.toISOString(),
        to: ask.to.toISOString(),
        label: ask.label,
        limit: String(EVALUATIONS_PAGE),
      })
      if (cursor) query.set('cursor', cursor)
      const url = `${traceUrl(base, TRACE_ROUTES.evaluations, { id: evaluatorId })}?${query}`
      const answer = await request(
        'GET',
        url,
        undefined,
        evaluationsPageSchema,
        `the evaluations of ${evaluatorId}`,
      )
      out.push(...answer.evaluations)
      cursor = answer.nextCursor
      if (!cursor) break
    }
    return out
  }
  return {
    destination: new URL(base).host,
    evaluations,
    judgeKeyEnv: judgeKeyEnv(env),
    evaluator: (name) =>
      post(
        traceUrl(base, TRACE_ROUTES.evaluator),
        evaluatorBody(name),
        evaluatorAnswerSchema,
        `the evaluator ${name}`,
      ),
    nativeEvaluator: (input) =>
      post(
        traceUrl(base, TRACE_ROUTES.evaluator),
        nativeEvaluatorBody(input),
        evaluatorAnswerSchema,
        `the evaluator ${input.name}`,
      ),
    listEvaluators: async () =>
      (
        await request(
          'GET',
          traceUrl(base, TRACE_ROUTES.evaluators),
          undefined,
          evaluatorsListSchema,
          'the evaluators',
        )
      ).evaluators,
    stopAutoRun: (evaluatorId) =>
      request(
        'PUT',
        traceUrl(base, TRACE_ROUTES.evaluatorUpdate, { id: evaluatorId }),
        { autoEnabled: false },
        evaluatorAnswerSchema,
        `the evaluator ${evaluatorId}`,
      ),
    calibrate: (evaluatorId, ask) =>
      post(
        traceUrl(base, TRACE_ROUTES.calibrate, { id: evaluatorId }),
        ask,
        calibrationAnswerSchema,
        `the calibration of ${evaluatorId}`,
      ),
    run: (evaluatorId, traceIds) =>
      request(
        'POST',
        traceUrl(base, TRACE_ROUTES.evaluatorRun, { id: evaluatorId }),
        { traceIds: [...traceIds] },
        runAnswerSchema,
        `the run of ${evaluatorId}`,
        RUN_TIMEOUT_MS,
      ),
    scores: (range) =>
      request(
        'GET',
        `${traceUrl(base, TRACE_ROUTES.scores)}?${new URLSearchParams({ range })}`,
        undefined,
        scoresAnswerSchema,
        `the scores over ${range}`,
        SCORES_TIMEOUT_MS,
      ),
    runJob: (jobId) =>
      request(
        'GET',
        traceUrl(base, TRACE_ROUTES.evaluatorRunJob, { id: jobId }),
        undefined,
        runJobSchema,
        `the run job ${jobId}`,
      ),
  }
}
