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
  /** The evaluator that holds a judge's verdicts, created or put back as the factory keeps it. */
  evaluator(name: string): Promise<EvaluatorAnswer>
  calibrate(evaluatorId: string, ask: CalibrationAsk): Promise<CalibrationAnswer>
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
  const base = traceBase(env)
  if (!base) return undefined
  async function post<T>(
    url: string,
    body: unknown,
    schema: z.ZodType<T>,
    what: string,
  ): Promise<T> {
    let response: Response
    try {
      response = await send(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...traceHeaders(env) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      })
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
  return {
    evaluator: (name) =>
      post(
        traceUrl(base, TRACE_ROUTES.evaluator),
        evaluatorBody(name),
        evaluatorAnswerSchema,
        `the evaluator ${name}`,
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
