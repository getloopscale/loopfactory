import { describe, expect, it } from 'vitest'

import {
  JudgeModel,
  SettingsChange,
  modelOf,
  parseSaved,
  rateOf,
  resolve,
  withChange,
} from './settings'
import { DECISIONS_JUDGE_MODEL } from './decisions'
import { SCORER_KEYS } from './scorers'

const ENV = { FACTORY_SCORER_SAMPLE: '20', FACTORY_SCORER_MODEL: 'vendor/judge' }

/** The scorers the Decisions measurement covered (#1706): their judge is the Decisions API unless the owner chose one. */
const MEASURED: readonly string[] = ['efficiency', 'task_compliance']

describe('resolve', () => {
  it('is what the environment says when nothing is saved', () => {
    const settings = resolve({}, { ...ENV, FACTORY_SELF_IMPROVEMENT_MODE: 'auto' })
    expect(settings.mode).toBe('auto')
    // Every scorer, in the order of SCORER_KEYS: one written on the panel too (#1102).
    expect(settings.scorers).toEqual(
      SCORER_KEYS.map((scorer) => {
        const model = MEASURED.includes(scorer) ? DECISIONS_JUDGE_MODEL : 'vendor/judge'
        return {
          scorer,
          enabled: true,
          sample: 20,
          model,
          modelChosen: false,
          defaultModel: model,
        }
      }),
    )
    expect(settings.scorers.map((s) => s.scorer).slice(0, 3)).toEqual([
      'efficiency',
      'task_compliance',
      'rework',
    ])
  })

  it('is trial with a sample of 10 with nothing saved and nothing in the environment', () => {
    const settings = resolve({}, {})
    expect(settings.mode).toBe('trial')
    expect(settings.scorers.map((s) => s.sample)).toEqual(SCORER_KEYS.map(() => 10))
  })

  it('puts what was saved over the environment, field by field', () => {
    const settings = resolve(
      { mode: 'off', scorers: { rework: { enabled: false, sample: 0, model: 'other/judge' } } },
      { ...ENV, FACTORY_SELF_IMPROVEMENT_MODE: 'auto' },
    )
    expect(settings.mode).toBe('off')
    expect(settings.scorers[2]).toEqual({
      scorer: 'rework',
      enabled: false,
      sample: 0,
      model: 'other/judge',
      modelChosen: true,
      defaultModel: 'vendor/judge',
    })
    expect(settings.scorers[0]).toMatchObject({
      enabled: true,
      sample: 20,
      model: DECISIONS_JUDGE_MODEL,
    })
  })

  it('judges efficiency and task compliance on the Decisions API, whatever FACTORY_SCORER_MODEL says', () => {
    const settings = resolve({}, ENV)
    const byScorer = Object.fromEntries(settings.scorers.map((s) => [s.scorer, s.model]))
    expect(byScorer).toEqual({
      efficiency: DECISIONS_JUDGE_MODEL,
      task_compliance: DECISIONS_JUDGE_MODEL,
      rework: 'vendor/judge',
    })
  })

  it('lets the owner put a text judge back on a scorer the Decisions API judges by default', () => {
    const settings = resolve({ scorers: { efficiency: { model: 'vendor/judge' } } }, ENV)
    expect(settings.scorers[0]).toMatchObject({
      model: 'vendor/judge',
      modelChosen: true,
      defaultModel: DECISIONS_JUDGE_MODEL,
    })
  })
})

describe('rateOf and modelOf', () => {
  const settings = resolve(
    {
      scorers: { efficiency: { enabled: false, sample: 80 }, rework: { model: 'other/judge' } },
    },
    ENV,
  )

  it('samples nothing for a scorer that is turned off, whatever its sample', () => {
    expect(rateOf(settings)('efficiency')).toBe(0)
    expect(rateOf(settings)('rework')).toBe(20)
  })

  it('names the model chosen for a scorer and the default for the others', () => {
    expect(modelOf(settings, ENV)('rework')).toBe('other/judge')
    expect(modelOf(settings, ENV)('efficiency')).toBe(DECISIONS_JUDGE_MODEL)
    expect(modelOf(settings, ENV)('task_compliance')).toBe(DECISIONS_JUDGE_MODEL)
  })
})

describe('withChange', () => {
  it('changes only the fields the change names', () => {
    const saved = { mode: 'auto' as const, scorers: { rework: { sample: 40, model: 'a/b' } } }
    expect(withChange(saved, { scorers: { rework: { enabled: false } } })).toEqual({
      mode: 'auto',
      scorers: { rework: { sample: 40, model: 'a/b', enabled: false } },
    })
  })

  it('goes back to the default model when the change says null', () => {
    const saved = { scorers: { rework: { sample: 40, model: 'a/b' } } }
    expect(withChange(saved, { scorers: { rework: { model: null } } })).toEqual({
      scorers: { rework: { sample: 40 } },
    })
  })

  it('saves a mode over the one that was saved, and no mode when none was ever chosen', () => {
    expect(withChange({ mode: 'auto' }, { mode: 'off' }).mode).toBe('off')
    expect('mode' in withChange({}, { scorers: { rework: { sample: 1 } } })).toBe(false)
  })

  it('does not touch the stored value it started from', () => {
    const saved = { scorers: { rework: { sample: 40 } } }
    withChange(saved, { scorers: { rework: { sample: 5 } } })
    expect(saved).toEqual({ scorers: { rework: { sample: 40 } } })
  })
})

describe('parseSaved', () => {
  it('reads what was stored', () => {
    expect(parseSaved('{"mode":"auto","scorers":{"rework":{"sample":5}}}')).toEqual({
      mode: 'auto',
      scorers: { rework: { sample: 5 } },
    })
  })

  it('is nothing saved for no value, text that is not JSON or JSON that is not an object', () => {
    expect(parseSaved(undefined)).toEqual({})
    expect(parseSaved('{')).toEqual({})
    expect(parseSaved('[1]')).toEqual({})
  })

  it('drops a retired scorer (#1947) and keeps every other one saved', () => {
    expect(
      parseSaved(
        '{"mode":"auto","scorers":{"verbosity":{"sample":5},"efficiency":{"enabled":false}}}',
      ),
    ).toEqual({ mode: 'auto', scorers: { efficiency: { enabled: false } } })
  })

  it('drops a field that does not read and keeps the ones that do', () => {
    expect(
      parseSaved('{"mode":"loud","scorers":{"rework":{"sample":500,"enabled":false}}}'),
    ).toEqual({ scorers: { rework: { enabled: false } } })
  })
})

describe('SettingsChange', () => {
  it('takes a mode and the fields of known scorers', () => {
    expect(
      SettingsChange.safeParse({
        mode: 'auto',
        scorers: { efficiency: { sample: 0, model: null } },
      }).success,
    ).toBe(true)
  })

  it.each([
    [{ mode: 'loud' }],
    [{ scorers: { unknown: { sample: 1 } } }],
    [{ scorers: { efficiency: { sample: 101 } } }],
    [{ scorers: { efficiency: { sample: -1 } } }],
    [{ scorers: { efficiency: { sample: 1.5 } } }],
    [{ scorers: { efficiency: { speed: 1 } } }],
    [{ extra: true }],
  ])('refuses %j', (change) => {
    expect(SettingsChange.safeParse(change).success).toBe(false)
  })
})

describe('JudgeModel', () => {
  it.each(['openrouter/openai/gpt-4.1-mini', 'claude-opus-5-5', 'vendor/model:free', 'a'])(
    'takes %s',
    (model) => {
      expect(JudgeModel.safeParse(model).success).toBe(true)
    },
  )

  it.each(['', '   ', 'two words', 'a;rm -rf', '/leading', '$(x)', 'x'.repeat(121)])(
    'refuses %j',
    (model) => {
      expect(JudgeModel.safeParse(model).success).toBe(false)
    },
  )
})

describe('the false-pass threshold (#1235)', () => {
  it('is 20% when nobody saved one, and what was saved otherwise', () => {
    expect(resolve({}, {}).falsePassMax).toBe(0.2)
    expect(resolve(parseSaved('{"falsePassMax":0.05}'), {}).falsePassMax).toBe(0.05)
  })

  it('keeps the threshold through a change of something else, and changes it alone', () => {
    const saved = withChange({}, { falsePassMax: 0.1 })
    expect(saved.falsePassMax).toBe(0.1)
    expect(withChange(saved, { mode: 'auto' }).falsePassMax).toBe(0.1)
    expect(withChange(saved, { falsePassMax: 0.3 }).falsePassMax).toBe(0.3)
  })

  it('takes only a share from 0 to 1, and reads a stored one out of range as nothing saved', () => {
    expect(SettingsChange.safeParse({ falsePassMax: 0.5 }).success).toBe(true)
    expect(SettingsChange.safeParse({ falsePassMax: 1.5 }).success).toBe(false)
    expect(SettingsChange.safeParse({ falsePassMax: -0.1 }).success).toBe(false)
    expect(parseSaved('{"falsePassMax":7}').falsePassMax).toBeUndefined()
  })
})
