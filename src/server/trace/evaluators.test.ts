import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { instructionsFingerprint } from '../scoring/judge'
import { SCORERS } from '../scoring/scorers'

import { EVALUATOR_NAME, judgeEvaluatorName } from './evaluators'

const recorded = JSON.parse(
  readFileSync(
    join(__dirname, '../../test/recorded/looptrace-31f18d9-2026-12-28-openapi.json'),
    'utf8',
  ),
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
        { judgeModel: 'm', fingerprint: instructionsFingerprint(scorer.key) },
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
