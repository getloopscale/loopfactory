import { describe, expect, it } from 'vitest'

import { judgeEvaluatorName, nativeEvaluatorName } from '../trace/evaluators'

import { DECISIONS_JUDGE_MODEL } from './decisions'
import { instructionsFingerprint } from './judge'
import { evaluatorsToAsk, nativeNotOurs, pastNativeEvaluators, runsOnce } from './looptrace-store'
import { SCORERS, scorerOf } from './scorers'

const decisions = (scorer: Parameters<typeof instructionsFingerprint>[0]) => ({
  judgeModel: DECISIONS_JUDGE_MODEL,
  fingerprint: instructionsFingerprint(scorer, DECISIONS_JUDGE_MODEL),
})

const KEY = 'LOOPTRACE_JUDGE_KEY_DECISIONS'

describe('the evaluators a pass asks LoopTrace about (#1744)', () => {
  it('asks the exported and the native evaluator of a judge on Decisions', () => {
    for (const key of ['efficiency', 'task_compliance'] as const) {
      const judge = decisions(key)
      const asked = evaluatorsToAsk(scorerOf(key)!, judge, 40, KEY)
      expect(asked.map((a) => [a.kind, a.name])).toEqual([
        ['exported', judgeEvaluatorName(key, judge)],
        ['native', nativeEvaluatorName(key, judge)],
      ])
      const native = asked[1]!
      expect(native.kind === 'native' && native.input.sampling).toBe(0.4)
      expect(native.kind === 'native' && native.input.apiKeyEnv).toBe(KEY)
    }
  })

  it('asks only the exported evaluator when no key variable is configured for the native one', () => {
    for (const key of ['efficiency', 'task_compliance'] as const) {
      expect(
        evaluatorsToAsk(scorerOf(key)!, decisions(key), 40, undefined).map((a) => a.kind),
      ).toEqual(['exported'])
    }
  })

  it('asks only the exported evaluator of a text judge, or of a scorer with no band measured', () => {
    const text = { judgeModel: 'anthropic/claude-haiku-5.5', fingerprint: 'a1b2c3d4e5f60718' }
    for (const scorer of SCORERS) {
      expect(evaluatorsToAsk(scorer, text, 40, KEY).map((a) => a.kind)).toEqual(['exported'])
    }
    for (const key of ['rework'] as const) {
      expect(evaluatorsToAsk(scorerOf(key)!, decisions(key), 40, KEY).map((a) => a.kind)).toEqual([
        'exported',
      ])
    }
  })
})

describe('nativeNotOurs', () => {
  it('takes a decisions evaluator under its own name, though it runs on its own', () => {
    expect(
      nativeNotOurs(
        { name: 'efficiency_native_0a1b2c3d', kind: 'decisions' },
        'efficiency_native_0a1b2c3d',
      ),
    ).toBeUndefined()
  })

  it('refuses another name or another kind', () => {
    expect(
      nativeNotOurs({ name: 'efficiency', kind: 'decisions' }, 'efficiency_native_0a1b2c3d'),
    ).toContain('efficiency')
    expect(
      nativeNotOurs(
        { name: 'efficiency_native_0a1b2c3d', kind: 'rule' },
        'efficiency_native_0a1b2c3d',
      ),
    ).toContain('rule')
  })
})

describe('the evaluators a run over the passes with a truth is asked for (#1754)', () => {
  const asked = (key: 'efficiency' | 'task_compliance', apiKeyEnv: string | undefined) =>
    evaluatorsToAsk(scorerOf(key)!, decisions(key), 10, apiKeyEnv)

  it('asks a run only for a native evaluator LoopTrace answered as the one the factory keeps', () => {
    for (const key of ['efficiency', 'task_compliance'] as const) {
      const [exported, native] = asked(key, KEY)
      expect(runsOnce(native!, undefined)).toBe(true)
      expect(runsOnce(exported!, undefined)).toBe(false)
    }
  })

  it('asks none for a refused native evaluator', () => {
    const [, native] = asked('efficiency', KEY)
    const refused = nativeNotOurs({ name: native!.name, kind: 'rule' }, native!.name)
    expect(refused).toBeDefined()
    expect(runsOnce(native!, refused)).toBe(false)
  })

  it('asks none when no key variable is configured, since no native evaluator is asked then', () => {
    for (const key of ['efficiency', 'task_compliance'] as const) {
      expect(asked(key, undefined).filter((a) => runsOnce(a, undefined))).toEqual([])
    }
  })
})

describe('the native evaluators of past judges a pass stops (#1885)', () => {
  const current = nativeEvaluatorName('efficiency', decisions('efficiency'))
  const past = nativeEvaluatorName('efficiency', { ...decisions('efficiency'), fingerprint: 'old' })
  const pastCompliance = nativeEvaluatorName('task_compliance', {
    ...decisions('task_compliance'),
    fingerprint: 'old',
  })
  const native = (name: string, over: Record<string, unknown> = {}) => ({
    id: `ev-${name}`,
    name,
    kind: 'decisions',
    enabled: true,
    autoEnabled: true,
    ...over,
  })
  const currentNative = (scorer: string) => (scorer === 'efficiency' ? current : undefined)

  it("stops a past judge's native evaluator, and every one of a scorer whose judge has none now", () => {
    const stopped = pastNativeEvaluators(
      [native(current), native(past), native(pastCompliance)],
      currentNative,
    )
    expect(stopped.map((e) => e.name)).toEqual([past, pastCompliance])
  })

  it("leaves the current judge's, one already stopped, an exported rule, another kind and a name of no scorer", () => {
    const exported = judgeEvaluatorName('efficiency', decisions('efficiency'))
    expect(
      pastNativeEvaluators(
        [
          native(current),
          native(past, { autoEnabled: false }),
          native(past, { autoEnabled: undefined }),
          native(exported, { kind: 'rule' }),
          native(past, { kind: 'llm_judge' }),
          native('efficiency_native_594ebba4_copy'),
          native('other_native_594ebba4'),
          native('my_efficiency_native_594ebba4'),
        ],
        currentNative,
      ),
    ).toEqual([])
  })
})

describe('the evaluators of a scorer no model judges any more (#1947)', () => {
  const judge = { judgeModel: 'anthropic/claude-haiku-5.5', fingerprint: 'a1b2c3d4e5f60718' }
  const verbosity = judgeEvaluatorName('verbosity', judge)
  const rework = judgeEvaluatorName('rework', judge)
  const reworkNative = nativeEvaluatorName('rework', judge)
  const evaluator = (name: string, over: Record<string, unknown> = {}) => ({
    id: `ev-${name}`,
    name,
    kind: 'rule',
    enabled: false,
    autoEnabled: true,
    ...over,
  })

  it('stops every one that runs on its own, of any kind, so it is kept with its verdicts and never deleted', () => {
    const stopped = pastNativeEvaluators(
      [
        evaluator(verbosity),
        evaluator(rework, { kind: 'llm_judge' }),
        evaluator(reworkNative, { kind: 'decisions' }),
      ],
      () => undefined,
    )
    expect(stopped.map((e) => e.name)).toEqual([verbosity, rework, reworkNative])
  })

  it('leaves one already stopped and a name that only starts like it', () => {
    expect(
      pastNativeEvaluators(
        [
          evaluator(verbosity, { autoEnabled: false }),
          evaluator(`${verbosity}_copy`),
          evaluator(`my_${rework}`),
        ],
        () => undefined,
      ),
    ).toEqual([])
  })
})
