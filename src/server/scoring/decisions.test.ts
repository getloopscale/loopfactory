import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { scorerInstructions } from '../agents/prompts/scorers'
import { judgeEvaluatorName } from '../trace/evaluators'

import {
  ABSTENTION_BANDS,
  DECISIONS_JUDGE_MODEL,
  DECISIONS_URL,
  DECISIONS_USD_PER_INPUT_TOKEN,
  MissingDecisionsKey,
  decisionsJudge,
  decisionsKey,
  decisionsQuestion,
  decisionsResponseSchema,
  readDecision,
  type DecisionsResponse,
} from './decisions'
import { instructionsFingerprint, modelScorerJudges } from './judge'
import { judgeLabelsOf } from './looptrace-calibration'
import { scorerOf, type Scorer } from './scorers'

/** A response of the Decisions API as recorded on 2026-12-29, parsed by the schema the backend reads it with. */
const recorded = (name: 'choice' | 'refusal'): DecisionsResponse =>
  decisionsResponseSchema.parse(
    JSON.parse(
      readFileSync(
        join(__dirname, `../../test/recorded/openai-decisions-2026-12-29-${name}.json`),
        'utf8',
      ),
    ),
  )

const efficiency = scorerOf('efficiency')!
const compliance = scorerOf('task_compliance')!
const KEY = 'test-decisions-key-not-real'

/** The recorded choice answer with other probabilities, so the band can be exercised. */
function withProbabilities(scorer: Scorer, choice: string, probabilities: Record<string, number>) {
  const base = recorded('choice')
  return decisionsResponseSchema.parse({
    ...base,
    answers: [
      {
        ...base.answers[0],
        choice,
        probabilities: judgeLabelsOf(scorer)
          .pass.concat(judgeLabelsOf(scorer).fail)
          .map((value) => ({ value, probability: probabilities[value] ?? 0 })),
      },
    ],
  })
}

function fakeFetch(body: unknown, status = 200) {
  return vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  )
}

describe('the question a scorer asks the Decisions API', () => {
  it("has one choice per judged label, each with the description the scorer's instructions give it", () => {
    for (const scorer of [efficiency, compliance]) {
      const question = decisionsQuestion(scorer)
      const { pass, fail } = judgeLabelsOf(scorer)
      expect(question.name).toBe('label')
      expect(question.type).toBe('choice')
      expect(question.choices.map((c) => c.value)).toEqual([...pass, ...fail])
      const text = scorerInstructions(scorer)
      for (const choice of question.choices) {
        expect(text).toContain(`- "${choice.value}": ${choice.description}`)
      }
      // The label that says the judge could not tell is no choice: a refusal or the band says it.
      expect(question.choices.map((c) => c.value)).not.toContain('insufficient_evidence')
    }
  })

  it('keeps the instructions and drops the label list, the abstention sentence and the JSON format', () => {
    const { instructions } = decisionsQuestion(efficiency)
    expect(instructions).toContain(
      'Assess: Whether the agent reached its result without wasted work.',
    )
    expect(instructions).toContain('Choose exactly one label.')
    expect(instructions).not.toContain('insufficient_evidence')
    expect(instructions).not.toContain('"reason"')
    expect(instructions).not.toContain('{"label"')
    expect(instructions).not.toMatch(/^- "/m)
  })

  it('asks the task-compliance question about what the pass owed (#1946)', () => {
    const { instructions, choices } = decisionsQuestion(compliance)
    expect(instructions).toContain('Assess: Whether this one pass did what it owed')
    expect(instructions).toContain('<task-so-far>')
    expect(instructions).not.toContain('insufficient_evidence')
    expect(instructions).not.toContain('"cause"')
    expect(choices.find((c) => c.value === 'partial')?.description).toMatch(
      /^the pass left undone something it owed/,
    )
  })

  it('asks the task-compliance question with the change of the pass, as a new judge (#2041)', () => {
    const { instructions, choices } = decisionsQuestion(compliance)
    expect(instructions).toContain('<change> shows what this pass pushed')
    expect(choices.find((c) => c.value === 'fully_compliant')?.description).toContain(
      'shown by its change or a step of the transcript',
    )
    // The judge of #2012, which never saw the change, is not this one: its calibrations are not read for it.
    expect(instructionsFingerprint('task_compliance', DECISIONS_JUDGE_MODEL)).not.toBe(
      '66bd477579a8f9ea',
    )
    expect(ABSTENTION_BANDS.task_compliance).toEqual({ from: 0.72, to: 0.78 })
  })

  it('is sent to the Decisions endpoint with the key as a bearer token and the pass as input', async () => {
    const fetch = fakeFetch(recorded('choice'))
    await decisionsJudge(efficiency, { apiKey: KEY, fetch })('<pass-facts>...</pass-facts>')
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(DECISIONS_URL)
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEY}`)
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'gpt-6-luna',
      input: '<pass-facts>...</pass-facts>',
      questions: [decisionsQuestion(efficiency)],
    })
  })
})

describe('reading a Decisions answer', () => {
  it('records the chosen label, every probability, the confidence and the cost of the input', async () => {
    const reply = await decisionsJudge(efficiency, {
      apiKey: KEY,
      fetch: fakeFetch(recorded('choice')),
    })('pass')
    expect(reply.cost).toBeCloseTo(4555 * DECISIONS_USD_PER_INPUT_TOKEN, 12)
    expect(reply.decided.answer?.label.value).toBe('efficient')
    expect(reply.decided.answer?.label.judged).toBe(true)
    expect(reply.decided.passProbability).toBeCloseTo(0.96, 6)
    expect(reply.decided.confidence).toBe(0.8)
    expect(reply.decided.answer?.reason).toBe(
      'Decisions chose "efficient" with confidence 0.80. Label probabilities: efficient 0.81, minor_waste 0.15, ' +
        'significant_waste 0.03, severely_wasteful 0.01. The passing labels add up to 0.96, at or above 0.94: ' +
        'recorded as "efficient".',
    )
    expect(reply.decided.answer?.cause).toBeNull()
  })

  it('records a refusal as the label that says the judge could not tell, never a pass', () => {
    const decided = readDecision(efficiency, recorded('refusal'))
    expect(decided.answer?.label).toEqual({
      value: 'insufficient_evidence',
      score: 0,
      judged: false,
    })
    expect(decided.passProbability).toBeNull()
    expect(decided.answer?.reason).toBe(
      'Decisions refused to answer: recorded as "insufficient_evidence".',
    )
  })

  it('records a passing probability inside the band as could not tell, whatever label was chosen', () => {
    const band = ABSTENTION_BANDS.efficiency!
    const inside = (band.from + band.to) / 2
    const decided = readDecision(
      efficiency,
      withProbabilities(efficiency, 'efficient', {
        efficient: inside,
        significant_waste: 1 - inside,
      }),
    )
    expect(decided.answer?.label.value).toBe('insufficient_evidence')
    expect(decided.answer?.label.judged).toBe(false)
    expect(decided.passProbability).toBeCloseTo(inside, 6)
    expect(decided.answer?.reason).toContain('inside the abstention band')
  })

  it('records a passing probability under the band as a failure, on the most probable failing label', () => {
    const decided = readDecision(
      compliance,
      withProbabilities(compliance, 'fully_compliant', {
        fully_compliant: 0.4,
        minor_deviation: 0.1,
        partial: 0.3,
        non_compliant: 0.2,
      }),
    )
    expect(decided.answer?.label.value).toBe('partial')
    expect(decided.passProbability).toBeCloseTo(0.5, 6)
  })

  it('records a passing probability at the top of the band as a pass', () => {
    const band = ABSTENTION_BANDS.task_compliance!
    const decided = readDecision(
      compliance,
      withProbabilities(compliance, 'minor_deviation', {
        minor_deviation: band.to,
        partial: 1 - band.to,
      }),
    )
    expect(decided.answer?.label.value).toBe('minor_deviation')
  })

  it('reads a choice outside the scorer’s labels as no answer', () => {
    const decided = readDecision(
      efficiency,
      decisionsResponseSchema.parse({
        ...recorded('choice'),
        answers: [{ ...recorded('choice').answers[0], choice: 'perfect' }],
      }),
    )
    expect(decided.answer).toBeUndefined()
  })

  it('throws with the status and the error code, never the key or the body, when the API refuses', async () => {
    const judge = decisionsJudge(efficiency, {
      apiKey: KEY,
      fetch: fakeFetch(
        {
          error: { type: 'invalid_request_error', code: 'invalid_api_key', message: `bad ${KEY}` },
        },
        401,
      ),
    })
    const error = await judge('pass').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('401')
    expect((error as Error).message).toContain('invalid_api_key')
    expect((error as Error).message).not.toContain(KEY)
  })
})

describe('the key', () => {
  it('is refused clearly when the environment has none', () => {
    expect(() => decisionsKey({})).toThrow(MissingDecisionsKey)
    expect(() => decisionsKey({ OPENAI_DECISIONS_API_KEY: '  ' })).toThrow(
      /OPENAI_DECISIONS_API_KEY/,
    )
    expect(decisionsKey({ OPENAI_DECISIONS_API_KEY: KEY })).toBe(KEY)
  })

  it('stops a judge on the Decisions model before any request when it is missing', () => {
    const judges = modelScorerJudges(() => DECISIONS_JUDGE_MODEL, {})
    expect(() => judges('efficiency')).toThrow(MissingDecisionsKey)
  })
})

describe('the fingerprint of a Decisions judge', () => {
  it("differs from the text judge's, so its calibrations and its evaluator are its own", () => {
    for (const key of ['efficiency', 'task_compliance'] as const) {
      const decisions = instructionsFingerprint(key, DECISIONS_JUDGE_MODEL)
      const text = instructionsFingerprint(key, 'openrouter/google/gemini-3.8-flash')
      expect(decisions).toMatch(/^[0-9a-f]{16}$/)
      expect(decisions).not.toBe(text)
      expect(
        judgeEvaluatorName(key, { judgeModel: DECISIONS_JUDGE_MODEL, fingerprint: decisions }),
      ).not.toBe(judgeEvaluatorName(key, { judgeModel: DECISIONS_JUDGE_MODEL, fingerprint: text }))
    }
  })

  it('is the same for every text model, as it was before the Decisions backend', () => {
    expect(instructionsFingerprint('efficiency', 'a/b')).toBe(
      instructionsFingerprint('efficiency', 'c/d'),
    )
  })
})

describe('the abstention band', () => {
  it('is measured only for the scorers that default to the Decisions judge', () => {
    expect(Object.keys(ABSTENTION_BANDS).sort()).toEqual(['efficiency', 'task_compliance'])
    for (const band of Object.values(ABSTENTION_BANDS)) {
      expect(band.from).toBeLessThan(band.to)
      expect(band.from).toBeGreaterThan(0.5)
    }
  })

  it('refuses a scorer with no measured band rather than judge it with a guessed one', () => {
    expect(() => decisionsJudge(scorerOf('rework')!, { apiKey: KEY })).toThrow(/no abstention band/)
  })
})
