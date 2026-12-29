import { createHash } from 'node:crypto'

import { z } from 'zod'

import { scorerInstructions } from '../agents/prompts/scorers'
import {
  nativeEvaluatorName,
  type JudgeIdentity,
  type NativeEvaluatorInput,
} from '../trace/evaluators'

import type { DecidedAnswer, JudgeAnswer } from './answer'
import { judgeLabelsOf } from './looptrace-calibration'
import { cannotTellOf, labelOf, type Scorer, type ScorerKey, type ScorerLabel } from './scorers'

/**
 * A scorer's judge on OpenAI's Decisions API (#1706): the pass goes in as `input`, and one `choice` question built
 * from the scorer's own instructions comes back as a label with the probability of each label. The owner chose it
 * on 2026-12-29 after a measurement on production against the outcome labels of #1659 (efficiency kappa 0.55 against
 * -0.02 for the text judge, AUC 0.91; task compliance kappa 0.35 against 0.06). Decisions writes no reason, so the
 * verdict's reason states what it answered and nothing more.
 */

/** The judge model as a scorer's setting names it and a verdict records it. */
export const DECISIONS_JUDGE_MODEL = 'openai/gpt-6-luna'

/** The model the API takes: the only one Decisions serves. */
export const DECISIONS_API_MODEL = 'gpt-6-luna'

export const DECISIONS_URL = 'https://api.openai.com/v1/decisions'

/**
 * What one input token costs: $0.10 per million uncached input tokens of gpt-6-luna, with output tokens not
 * charged (https://developers.openai.com/api/docs/guides/decisions, read on 2026-12-29). A cached token costs less,
 * so the verdict's cost is an upper bound when part of the input was cached.
 */
export const DECISIONS_USD_PER_INPUT_TOKEN = 0.1 / 1_000_000

/** The environment variable that holds the key, read only where the judge is built. */
export const DECISIONS_KEY_VARIABLE = 'OPENAI_DECISIONS_API_KEY'

const TIMEOUT_MS = 120_000

export const isDecisionsModel = (model: string): boolean => model === DECISIONS_JUDGE_MODEL

/** A passing probability from `from` (included) to `to` (excluded) is a judge that could not tell. */
export type AbstentionBand = { from: number; to: number }

/**
 * The band of passing probability (the sum over the scorer's passing labels) inside which a verdict says the judge
 * could not tell. Under it the verdict fails, at or above it the verdict passes.
 *
 * Fitted on the 2026-12-29 measurement (130 efficiency and 65 task compliance passes of production with an outcome
 * label) under the gates a judge must pass to be trusted: abstention at most 8%, under `ABSTENTION_MAX` (10%) with
 * room, and false passes at most `DEFAULT_FALSE_PASS_MAX` (20%), the highest kappa first. Held out by leave one out,
 * that fit gave efficiency kappa 0.32 with 3 false passes of 14 and 6% abstention (low threshold from 0.605 to 0.925,
 * high from 0.825 to 0.935 across the folds), and task compliance kappa 0.40 with 8 false passes of 38 and 6%
 * abstention (low 0.59 to 0.75, high 0.745 to 0.775). Fitted on all the pairs it gave efficiency [0.925, 0.935) and
 * task compliance [0.745, 0.77); the bands are two-decimal bands around those, chosen on all the pairs: [0.92, 0.94)
 * gives efficiency kappa 0.37, 2 false passes of 13 and 9% abstention, and [0.72, 0.78) gives task compliance kappa
 * 0.43, 7 false passes of 37 and 8% abstention. A wider band (abstention near 20%) gave a higher kappa but would fail
 * `ABSTENTION_MAX`. Efficiency's high threshold sits so far up because 4 of its 14 failed passes had a passing
 * probability of 0.82 or more. Held out, no band met every gate at once (efficiency's kappa stays under `KAPPA_MIN`,
 * 0.4, and both false pass rates land just over the 20% limit), so these bands keep abstention inside its gate and leave the
 * calibration to say whether a judge is trusted.
 *
 * Only these two scorers were measured. Another scorer gets no Decisions judge until it is.
 */
export const ABSTENTION_BANDS: Partial<Record<ScorerKey, AbstentionBand>> = {
  efficiency: { from: 0.92, to: 0.94 },
  task_compliance: { from: 0.72, to: 0.78 },
}

export class MissingDecisionsKey extends Error {
  constructor() {
    super(
      `${DECISIONS_KEY_VARIABLE} is not set: a scorer whose judge model is ${DECISIONS_JUDGE_MODEL} needs an OpenAI key for the Decisions API`,
    )
    this.name = 'MissingDecisionsKey'
  }
}

/** The key, read at the boundary. It is never logged and never put in an error. */
export function decisionsKey(env: NodeJS.ProcessEnv): string {
  const key = env[DECISIONS_KEY_VARIABLE]?.trim()
  if (!key) throw new MissingDecisionsKey()
  return key
}

export type DecisionsQuestion = {
  name: 'label'
  type: 'choice'
  instructions: string
  choices: { value: string; description: string }[]
}

const LABEL_LINE = /^- "([^"]+)": (.*)$/

/** One edit of the text judge's instructions, which fails loudly when the instructions no longer read that way. */
function replaced(text: string, pattern: RegExp, by: string, scorer: Scorer): string {
  if (!pattern.test(text)) {
    throw new Error(
      `the instructions of the ${scorer.key} judge no longer hold ${pattern}, so its Decisions question cannot be built from them`,
    )
  }
  return text.replace(pattern, by)
}

/**
 * The question asked for a scorer: its judge's instructions (`scorerInstructions`, unchanged) with the label list
 * moved into the choices, each with the description the instructions give it, and without what a choice question
 * does not answer: the label that says the judge could not tell (a refusal or the band says it) and the JSON format.
 */
export function decisionsQuestion(scorer: Scorer): DecisionsQuestion {
  const text = scorerInstructions(scorer)
  const described = new Map<string, string>()
  for (const line of text.split('\n')) {
    const match = LABEL_LINE.exec(line)
    if (match) described.set(match[1]!, match[2]!)
  }
  let instructions = text
    .split('\n')
    .filter((line) => !LABEL_LINE.test(line))
    .join('\n')
  instructions = replaced(
    instructions,
    /Answer exactly one of these labels:\n/,
    'Choose exactly one label.\n',
    scorer,
  )
  instructions = replaced(
    instructions,
    / When they do not show enough, answer "[^"]+" and never guess\./,
    '',
    scorer,
  )
  instructions = replaced(instructions, /\n\n"reason" is one or two sentences[\s\S]*$/, '', scorer)
  const { pass, fail } = judgeLabelsOf(scorer)
  return {
    name: 'label',
    type: 'choice',
    instructions,
    choices: [...pass, ...fail].map((value) => {
      const description = described.get(value)
      if (!description) {
        throw new Error(`the instructions of the ${scorer.key} judge do not describe "${value}"`)
      }
      return { value, description }
    }),
  }
}

/** What the backend reads of a response; anything else the API adds is ignored. */
export const decisionsResponseSchema = z.object({
  answers: z.array(
    z.union([
      z.object({
        type: z.literal('choice'),
        name: z.string(),
        choice: z.string(),
        probabilities: z.array(z.object({ value: z.string(), probability: z.number() })),
        confidence: z.number().optional(),
      }),
      z.object({ type: z.literal('refusal'), name: z.string().optional() }),
    ]),
  ),
  usage: z.object({ input_tokens: z.number().int().nonnegative() }),
})
export type DecisionsResponse = z.infer<typeof decisionsResponseSchema>

const two = (value: number) => value.toFixed(2)

/** The judged label of one side with the highest probability; the chosen one when it is on that side. */
function labelOn(
  scorer: Scorer,
  side: readonly string[],
  choice: string,
  probability: (value: string) => number,
): ScorerLabel {
  const value = side.includes(choice)
    ? choice
    : [...side].sort((a, b) => probability(b) - probability(a))[0]!
  return labelOf(scorer, value)!
}

/**
 * The verdict a Decisions answer gives. A refusal, or a passing probability inside the scorer's band, is the label
 * that says the judge could not tell (`judged` false), never a pass. An answer that names a label the scorer does not
 * have, or gives no probabilities, is no answer, which the caller records as an error.
 */
export function readDecision(scorer: Scorer, response: DecisionsResponse): DecidedAnswer {
  const band = bandOf(scorer)
  const cannotTell = cannotTellOf(scorer)!
  const answer = response.answers.find((a) => a.name === 'label') ?? response.answers[0]
  if (!answer) return { answer: undefined, passProbability: null, confidence: null }
  if (answer.type === 'refusal') {
    return {
      answer: {
        label: cannotTell,
        reason: `Decisions refused to answer: recorded as "${cannotTell.value}".`,
        cause: null,
      },
      passProbability: null,
      confidence: null,
    }
  }
  const { pass, fail } = judgeLabelsOf(scorer)
  const judged = [...pass, ...fail]
  const known = answer.probabilities.every((p) => judged.includes(p.value))
  if (!judged.includes(answer.choice) || answer.probabilities.length === 0 || !known) {
    return { answer: undefined, passProbability: null, confidence: answer.confidence ?? null }
  }
  const probability = (value: string) =>
    answer.probabilities.find((p) => p.value === value)?.probability ?? 0
  // Rounded so a sum such as 0.9 + 0.04 lands on the threshold it equals.
  const passProbability = Math.round(pass.reduce((sum, v) => sum + probability(v), 0) * 1e4) / 1e4
  const confidence = answer.confidence ?? null
  let label: ScorerLabel
  let where: string
  if (passProbability >= band.to) {
    label = labelOn(scorer, pass, answer.choice, probability)
    where = `at or above ${two(band.to)}`
  } else if (passProbability < band.from) {
    label = labelOn(scorer, fail, answer.choice, probability)
    where = `under ${two(band.from)}`
  } else {
    label = cannotTell
    where = `inside the abstention band [${two(band.from)}, ${two(band.to)})`
  }
  const listed = answer.probabilities.map((p) => `${p.value} ${two(p.probability)}`).join(', ')
  const reason =
    `Decisions chose "${answer.choice}"${confidence === null ? '' : ` with confidence ${two(confidence)}`}. ` +
    `Label probabilities: ${listed}. The passing labels add up to ${two(passProbability)}, ${where}: ` +
    `recorded as "${label.value}".`
  const verdict: JudgeAnswer = { label, reason, cause: null }
  return { answer: verdict, passProbability, confidence }
}

function bandOf(scorer: Scorer): AbstentionBand {
  const band = ABSTENTION_BANDS[scorer.key]
  if (!band) {
    throw new Error(
      `the ${scorer.key} scorer has no abstention band measured for ${DECISIONS_JUDGE_MODEL}: choose another judge model for it`,
    )
  }
  return band
}

/**
 * What tells this judge apart from the text judge of the same scorer (#1235, #1706): the backend, the API model,
 * the question and the band. A change of any of them makes every calibration of the judge stale.
 */
export function decisionsFingerprint(scorer: Scorer): string {
  const identity = JSON.stringify({
    backend: 'decisions',
    model: DECISIONS_API_MODEL,
    question: decisionsQuestion(scorer),
    band: ABSTENTION_BANDS[scorer.key] ?? null,
  })
  return createHash('sha256').update(identity).digest('hex').slice(0, 16)
}

/**
 * The evaluator LoopTrace runs by itself for a scorer's Decisions judge (#1744): the same question, labels and band
 * as the judge inside the factory, on the passes of the roles the scorer judges, at its sample (a whole percentage),
 * with the key the LoopTrace holds under `apiKeyEnv`. Undefined when the judge is not on Decisions, the scorer has no
 * band measured or no key variable is configured. Once its calibration passes, it judges the scorer instead of the
 * judge here, which the factory then never asks, the Decisions API included (#1745, #1746).
 */
export function nativeEvaluatorOf(
  scorer: Scorer,
  judge: JudgeIdentity,
  sample: number,
  apiKeyEnv: string | undefined,
): NativeEvaluatorInput | undefined {
  if (!apiKeyEnv || !isDecisionsModel(judge.judgeModel)) return undefined
  const band = ABSTENTION_BANDS[scorer.key]
  if (!band || !cannotTellOf(scorer)) return undefined
  const question = decisionsQuestion(scorer)
  return {
    name: nativeEvaluatorName(scorer.key, judge),
    instructions: question.instructions,
    choices: question.choices,
    passChoices: [...judgeLabelsOf(scorer).pass],
    abstainBand: { min: band.from, max: band.to },
    apiKeyEnv,
    roles: [...scorer.roles],
    sampling: Math.min(1, Math.max(0, sample / 100)),
  }
}

/** Why the API refused, from its error object only: never its message, which may quote the key. */
async function refusal(response: Response): Promise<string> {
  let code = ''
  try {
    const body = (await response.json()) as { error?: { type?: unknown; code?: unknown } }
    code = [body.error?.type, body.error?.code].filter((v) => typeof v === 'string').join(' ')
  } catch {
    // A body that is not JSON says nothing more than the status.
  }
  return `the Decisions API answered ${response.status}${code ? ` (${code})` : ''}`
}

export type DecisionsJudgeOptions = {
  apiKey: string
  fetch?: typeof fetch
  timeoutMs?: number
}

/** A scorer's judge on the Decisions API. It throws when the API refuses, so the pass is asked about again later. */
export function decisionsJudge(
  scorer: Scorer,
  options: DecisionsJudgeOptions,
): (message: string) => Promise<{ decided: DecidedAnswer; cost: number }> {
  bandOf(scorer)
  const question = decisionsQuestion(scorer)
  const send = options.fetch ?? fetch
  return async (message) => {
    const response = await send(DECISIONS_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: DECISIONS_API_MODEL, input: message, questions: [question] }),
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(await refusal(response))
    const body: unknown = await response.json()
    const read = decisionsResponseSchema.safeParse(body)
    if (!read.success) {
      // Like a text judge's answer that does not parse: recorded as an error, not asked again.
      const tokens = z.object({ usage: z.object({ input_tokens: z.number() }) }).safeParse(body)
      return {
        decided: { answer: undefined, passProbability: null, confidence: null },
        cost: tokens.success ? tokens.data.usage.input_tokens * DECISIONS_USD_PER_INPUT_TOKEN : 0,
      }
    }
    return {
      decided: readDecision(scorer, read.data),
      cost: read.data.usage.input_tokens * DECISIONS_USD_PER_INPUT_TOKEN,
    }
  }
}
