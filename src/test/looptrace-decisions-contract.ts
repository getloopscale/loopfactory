/**
 * What LoopTrace accepts as the body of `POST /v1/evaluators` for a `decisions` evaluator (loop-trace #102, #107),
 * kept apart from the factory's own idea of it (`trace/evaluators.ts`) so a test fails when the body drifts.
 *
 * The recorded OpenAPI document (`recorded/looptrace-v0.72.1-openapi.json`) predates the `decisions` kind and lists no
 * request bodies, so this is written from LoopTrace's `decisionsConfigSchema` and its filter clause as the owner
 * described them on #1744: the config is strict and takes `instructions`, `choices`, `passChoices`, `inputFields`,
 * `abstainBand: {min, max}` and `apiKeyEnv`; a filter clause is `{column, op, value}` over a span column, with no
 * attribute column. Only the operator the owner named is listed. Replace this with the recorded document's schema
 * once a LoopTrace release documents the kind.
 */

import { z } from 'zod'

/** `EvaluatorRecord.name` in the recorded document. */
const NAME = /^[a-z0-9_-]{1,64}$/
/** `endpoint.apiKeyEnv` of an `llm_judge` in the recorded document: the variables an evaluator may name. */
const API_KEY_ENV = /^LOOPTRACE_JUDGE_KEY_[A-Z0-9_]{1,64}$/

export const FILTER_COLUMNS = [
  'name',
  'model',
  'provider',
  'sessionId',
  'statusCode',
  'toolName',
] as const

const probability = z.number().min(0).max(1)

export const decisionsConfigSchema = z
  .object({
    instructions: z.string().min(1),
    choices: z
      .array(z.object({ value: z.string().min(1), description: z.string() }).strict())
      .min(2),
    passChoices: z.array(z.string().min(1)).min(1),
    inputFields: z.array(z.string().min(1)).optional(),
    abstainBand: z.object({ min: probability, max: probability }).strict(),
    apiKeyEnv: z.string().regex(API_KEY_ENV),
  })
  .strict()
  .refine((c) => c.passChoices.every((p) => c.choices.some((choice) => choice.value === p)), {
    message: 'every pass choice is one of the choices',
  })
  .refine((c) => c.abstainBand.min <= c.abstainBand.max, {
    message: 'the band starts at or under where it ends',
  })

export const filterClauseSchema = z
  .object({
    column: z.enum(FILTER_COLUMNS),
    op: z.enum(['anyOf']),
    value: z.array(z.string().min(1)).min(1),
  })
  .strict()

export const decisionsEvaluatorBodySchema = z
  .object({
    name: z.string().regex(NAME),
    kind: z.literal('decisions'),
    config: decisionsConfigSchema,
    target: z.string(),
    enabled: z.boolean(),
    autoEnabled: z.boolean(),
    sampling: probability,
    filter: z.array(filterClauseSchema),
    passLabel: z.string().optional(),
    failLabel: z.string().optional(),
  })
  .strict()
