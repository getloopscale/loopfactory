/**
 * The judges' side of LoopTrace (#1670): one evaluator per judge (#1706), which holds the verdicts the factory sends
 * as `eval.<evaluator>.label`, and its calibration against the scorer's own truth on each pass (`truth.ts`). Reached
 * only through the console contract (`contract.ts`). LoopTrace calibrates an evaluator by id, so each judge gets one,
 * a `rule` evaluator that is off and never runs on its own: LoopTrace's evaluators are `rule` or `llm_judge`, and
 * only an `llm_judge` calls a model. Creating it is idempotent, since LoopTrace upserts an evaluator by name.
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

/** LoopTrace gave no answer the factory reads: down, refused the request, or answered in another shape. */
export class LoopTraceUnreached extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LoopTraceUnreached'
  }
}

export type LoopTraceJudges = {
  /** The key variable the native evaluators name (`judgeKeyEnv`); none is created without it (#1744). */
  judgeKeyEnv?: string
  /** The evaluator that holds a judge's verdicts, created or put back as the factory keeps it. */
  evaluator(name: string): Promise<EvaluatorAnswer>
  /** The evaluator LoopTrace runs by itself for a judge (#1744), created or put back as the body says. */
  nativeEvaluator(input: NativeEvaluatorInput): Promise<EvaluatorAnswer>
  calibrate(evaluatorId: string, ask: CalibrationAsk): Promise<CalibrationAnswer>
  /**
   * The verdicts an evaluator wrote over a period with one label (#1745), every page up to `EVALUATIONS_PAGES`.
   * Throws `LoopTraceUnreached` when LoopTrace gives no answer the factory reads.
   */
  evaluations(
    evaluatorId: string,
    ask: { from: Date; to: Date; label: string },
  ): Promise<EvaluationAnswer[]>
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
    url: string,
    body: unknown,
    schema: z.ZodType<T>,
    what: string,
  ): Promise<T> {
    let response: Response
    try {
      response = await send(
        url,
        body === undefined
          ? { method: 'GET', headers: traceHeaders(env), signal: AbortSignal.timeout(30_000) }
          : {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...traceHeaders(env) },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(30_000),
            },
      )
    } catch (error) {
      throw new LoopTraceUnreached(`${what}: ${message(error)}`)
    }
    const text = await response.text()
    if (!response.ok) {
      const code = /"code"\s*:\s*"([A-Z_]+)"/.exec(text)?.[1]
      throw new LoopTraceUnreached(
        `${what}: LoopTrace answered ${response.status}${code ? ` ${code}` : ''}`,
      )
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
    request(url, body, schema, what)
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
    calibrate: (evaluatorId, ask) =>
      post(
        traceUrl(base, TRACE_ROUTES.calibrate, { id: evaluatorId }),
        ask,
        calibrationAnswerSchema,
        `the calibration of ${evaluatorId}`,
      ),
  }
}
