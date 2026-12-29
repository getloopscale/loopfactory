import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ABSTENTION_BANDS, DECISIONS_JUDGE_MODEL, nativeEvaluatorOf } from '../scoring/decisions'
import { instructionsFingerprint } from '../scoring/judge'
import { SCORERS, scorerOf } from '../scoring/scorers'

import {
  EVALUATOR_NAME,
  isNativeEvaluatorName,
  judgeEvaluatorName,
  nativeEvaluatorBody,
  nativeEvaluatorName,
} from './evaluators'

const recorded = JSON.parse(
  readFileSync(join(__dirname, '../../test/recorded/looptrace-v0.72.1-openapi.json'), 'utf8'),
) as {
  components: {
    schemas: Record<string, { oneOf?: { properties: { name: { pattern?: string } } }[] }>
  }
}

const judge = { judgeModel: 'anthropic/claude-haiku-5.5', fingerprint: 'a1b2c3d4e5f60718' }

describe("a judge's evaluator in LoopTrace (#1706)", () => {
  it('is named after the scorer and a hash of the model and the instructions, the same on every call', () => {
    const name = judgeEvaluatorName('efficiency', judge)
    expect(name).toMatch(/^efficiency_[0-9a-f]{8}$/)
    expect(judgeEvaluatorName('efficiency', { ...judge })).toBe(name)
    const digest = createHash('sha256')
      .update(`${judge.judgeModel}\n${judge.fingerprint}`)
      .digest('hex')
    expect(name).toBe(`efficiency_${digest.slice(0, 8)}`)
  })

  it('is another evaluator for another model, other instructions or another scorer', () => {
    const name = judgeEvaluatorName('efficiency', judge)
    expect(judgeEvaluatorName('efficiency', { ...judge, judgeModel: 'openai/gpt-6' })).not.toBe(
      name,
    )
    expect(
      judgeEvaluatorName('efficiency', { ...judge, fingerprint: '0000000000000000' }),
    ).not.toBe(name)
    expect(judgeEvaluatorName('verbosity', judge)).not.toBe(name)
    // The scorer's own name is the evaluator every judge shared before.
    expect(name).not.toBe('efficiency')
  })

  it('is a name LoopTrace accepts for an evaluator and reads back from an eval attribute, for every scorer', () => {
    const long = { judgeModel: `vendor/${'x'.repeat(300)}.v2:beta`, fingerprint: 'f'.repeat(64) }
    for (const scorer of SCORERS) {
      for (const one of [
        judge,
        long,
        { judgeModel: 'm', fingerprint: instructionsFingerprint(scorer.key, 'm') },
      ]) {
        const name = judgeEvaluatorName(scorer.key, one)
        expect(name).toMatch(EVALUATOR_NAME)
        expect(name.length).toBeLessThanOrEqual(64)
        // LoopTrace reads `eval.<name>.label` with /^eval\.([^.]+)\.(score|label|explanation)$/.
        expect(/^eval\.([^.]+)\.label$/.exec(`eval.${name}.label`)?.[1]).toBe(name)
      }
    }
    // The rule is the one LoopTrace documents for an evaluator's name.
    const record = recorded.components.schemas.EvaluatorRecord!.oneOf!
    for (const kind of record) expect(kind.properties.name.pattern).toBe(EVALUATOR_NAME.source)
  })

  it('refuses a scorer whose name LoopTrace would refuse', () => {
    expect(() => judgeEvaluatorName('Not.A.Scorer', judge)).toThrow(/LoopTrace/)
  })
})

describe('the native Decisions evaluator of a scorer (#1744)', () => {
  const efficiency = scorerOf('efficiency')!
  const decisions = {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('efficiency', DECISIONS_JUDGE_MODEL),
  }

  it('is named apart from the exported evaluator, with the same hash, and LoopTrace accepts the name', () => {
    const exported = judgeEvaluatorName('efficiency', decisions)
    const native = nativeEvaluatorName('efficiency', decisions)
    expect(native).toBe(`efficiency_native_${exported.slice('efficiency_'.length)}`)
    expect(native).not.toBe(exported)
    expect(native).toMatch(EVALUATOR_NAME)
    for (const scorer of SCORERS) {
      expect(nativeEvaluatorName(scorer.key, decisions)).toMatch(EVALUATOR_NAME)
      expect(isNativeEvaluatorName(nativeEvaluatorName(scorer.key, decisions))).toBe(true)
      expect(isNativeEvaluatorName(judgeEvaluatorName(scorer.key, decisions))).toBe(false)
      expect(isNativeEvaluatorName(scorer.key)).toBe(false)
    }
    expect(isNativeEvaluatorName(null)).toBe(false)
  })

  it("runs the scorer's own question, labels, pass label and band on its roles, at its sample", () => {
    const input = nativeEvaluatorOf(efficiency, decisions, 30)!
    const body = nativeEvaluatorBody(input)
    expect(body).toMatchObject({
      name: nativeEvaluatorName('efficiency', decisions),
      kind: 'decisions',
      enabled: true,
      autoEnabled: true,
      sampling: 0.3,
      config: {
        model: 'gpt-6-luna',
        labels: {
          pass: ['efficient', 'minor_waste'],
          fail: ['significant_waste', 'severely_wasteful'],
        },
        abstainLabel: 'insufficient_evidence',
        abstentionBand: ABSTENTION_BANDS.efficiency,
      },
      filter: [
        { attribute: 'gen_ai.operation.name', op: 'eq', value: 'invoke_agent' },
        { attribute: 'factory.role', op: 'in', values: ['builder', 'merger'] },
      ],
    })
    expect(body.config.question.type).toBe('choice')
    expect(body.config.question.choices.map((c) => c.value)).toEqual([
      'efficient',
      'minor_waste',
      'significant_waste',
      'severely_wasteful',
    ])
    expect(body.config.question.instructions).not.toContain('insufficient_evidence')
  })

  it('sends the same body on a second pass with nothing changed', () => {
    const first = JSON.stringify(nativeEvaluatorBody(nativeEvaluatorOf(efficiency, decisions, 30)!))
    const again = JSON.stringify(nativeEvaluatorBody(nativeEvaluatorOf(efficiency, decisions, 30)!))
    expect(again).toBe(first)
    expect(
      JSON.stringify(nativeEvaluatorBody(nativeEvaluatorOf(efficiency, decisions, 50)!)),
    ).not.toBe(first)
  })

  it('is none for a judge that is not on Decisions, or a scorer with no band measured', () => {
    const text = { judgeModel: 'anthropic/claude-haiku-5.5', fingerprint: 'a1b2c3d4e5f60718' }
    expect(nativeEvaluatorOf(efficiency, text, 30)).toBeUndefined()
    expect(nativeEvaluatorOf(scorerOf('verbosity')!, decisions, 30)).toBeUndefined()
    expect(nativeEvaluatorOf(scorerOf('task_compliance')!, decisions, 100)?.roles).toEqual(
      scorerOf('task_compliance')!.roles,
    )
  })
})
