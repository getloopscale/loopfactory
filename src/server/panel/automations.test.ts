import { describe, expect, it } from 'vitest'

import { en } from '../../app/lib/copy/en'
import { ptBR } from '../../app/lib/copy/pt-BR'

import { AUTOMATIONS, automationsView, DECISION_OF, DECISION_TABLES, modeOf } from './automations'

const NONE = { releaseOverrides: 0, latest: {} }
const view = (env: NodeJS.ProcessEnv, facts = NONE) =>
  Object.fromEntries(automationsView(env, facts).automations.map((a) => [a.id, a]))

describe('the catalog of automations (#1099)', () => {
  it('says what each automation does in both languages', () => {
    for (const a of AUTOMATIONS) {
      expect(en.automations.about[a.id as keyof typeof en.automations.about], a.id).toBeTruthy()
      expect(ptBR.automations.about[a.id as keyof typeof ptBR.automations.about], a.id).toBeTruthy()
    }
  })

  it('names one entry once and reads every decision table it lists', () => {
    const ids = AUTOMATIONS.map((a) => a.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(AUTOMATIONS.flatMap((a) => (a.history ? [a.history] : [])).sort()).toEqual(
      [...DECISION_TABLES].sort(),
    )
  })
})

describe('the modes in force', () => {
  it('is the default of each mode when nothing is set, and names the variable', () => {
    const all = view({})
    expect(all.improve?.modes).toEqual([
      { variable: 'FACTORY_IMPROVER_MODE', value: 'trial', source: 'default' },
    ])
    expect(all.schedule?.modes.map((m) => m.variable)).toEqual([
      'FACTORY_SCHEDULER_MODE',
      'FACTORY_READINESS_MODE',
    ])
    expect(all.coordinate?.modes.at(-1)).toEqual({
      variable: 'FACTORY_RELEASE_MODE',
      value: 'manual',
      source: 'default',
      overrides: 0,
    })
    expect(all['watch-promotions']?.modes[1]).toMatchObject({ value: 'hold', source: 'default' })
    expect(all.lens).toMatchObject({ kind: 'step', modes: [{ variable: 'FACTORY_LENS_MODE' }] })
    expect(all.lens?.schedule).toBeUndefined()
    expect(all['prune-ingress']?.modes).toEqual([])
  })

  it('takes what the environment sets', () => {
    const all = view({ FACTORY_DOGFOOD_MODE: 'off', FACTORY_LINE_STOP_SCOPE: 'fix_first' })
    expect(all.dogfood?.modes[0]).toMatchObject({ value: 'off', source: 'environment' })
    expect(all['watch-promotions']?.modes[1]).toMatchObject({
      value: 'fix_first',
      source: 'environment',
    })
  })

  it('shows a word the factory refuses as invalid, with what was set, instead of failing the page', () => {
    expect(view({ FACTORY_COORDINATOR_MODE: 'yes' }).coordinate?.modes[0]).toEqual({
      variable: 'FACTORY_COORDINATOR_MODE',
      value: 'invalid',
      raw: 'yes',
      source: 'environment',
    })
  })

  it('puts the self-improvement mode the owner saved over the environment', () => {
    const facts = { ...NONE, savedSelfImprovementMode: 'auto' }
    const all = view({ FACTORY_SELF_IMPROVEMENT_MODE: 'off' }, facts)
    expect(all['self-improve']?.modes[0]).toMatchObject({ value: 'auto', source: 'saved' })
    expect(all.improve?.modes[0]).toMatchObject({ value: 'trial', source: 'default' })
  })

  it('counts the repositories that choose their own release mode', () => {
    const spec = AUTOMATIONS.find((a) => a.id === 'coordinate')!.modes[2]!
    expect(modeOf(spec, { FACTORY_RELEASE_MODE: 'auto' }, { releaseOverrides: 2 })).toEqual({
      variable: 'FACTORY_RELEASE_MODE',
      value: 'auto',
      source: 'environment',
      overrides: 2,
    })
  })
})

describe('the newest decision', () => {
  const at = new Date('2026-12-01T10:00:00Z')

  it('is null for an automation whose table holds none, and absent for one that records none', () => {
    const all = view({})
    expect(all.improve?.lastDecision).toBeNull()
    expect(all.supervise && 'lastDecision' in all.supervise).toBe(false)
  })

  it('is the row of its own table', () => {
    const decision = DECISION_OF.dogfood_round({
      tag: 'v1.2.0',
      mode: 'trial',
      state: 'passed',
      repository: 'o/f',
      startedAt: at,
    })
    const all = view({}, { ...NONE, latest: { dogfood_round: decision } })
    expect(all.dogfood?.lastDecision).toEqual({
      table: 'dogfood_round',
      at: '2026-12-01T10:00:00.000Z',
      summary: 'v1.2.0 · trial · passed · o/f',
    })
    expect(all.coordinate?.lastDecision).toBeNull()
  })

  it('says each table in a line of its own values', () => {
    expect(
      DECISION_OF.coordinator_action({
        action: 'send_back',
        exceptionKind: 'checks_red',
        outcome: 'applied',
        taskId: 4,
        reason: 'red',
        at,
      }),
    ).toMatchObject({ summary: 'send_back · checks_red · applied · task 4', reason: 'red' })
    expect(
      DECISION_OF.scheduler_decision({ kind: 'order', mode: 'auto', taskId: 9, createdAt: at })
        .summary,
    ).toBe('order · auto · task 9')
    expect(
      DECISION_OF.improver_decision({
        outcome: 'skipped',
        mode: 'trial',
        repository: 'o/r',
        kind: 'missing_test',
        reason: 'busy',
        createdAt: at,
      }),
    ).toMatchObject({ summary: 'skipped · trial · o/r · missing_test', reason: 'busy' })
    expect(
      DECISION_OF.knowledge_curation({
        action: 'merge',
        mode: 'auto',
        status: 'pending',
        repository: 'o/r',
        createdAt: at,
      }).summary,
    ).toBe('merge · auto · pending · o/r')
    expect(
      DECISION_OF.scorer_verdict({
        scorer: 'verbosity',
        role: 'builder',
        label: null,
        outcome: 'error',
        createdAt: at,
      }).summary,
    ).toBe('verbosity · builder · error')
    expect(
      DECISION_OF.self_deploy({
        tag: 'v1.4.0',
        mode: 'trial',
        outcome: 'held',
        reason: 'its dogfood round found problems',
        createdAt: at,
      }),
    ).toMatchObject({
      summary: 'held · trial · v1.4.0',
      reason: 'its dogfood round found problems',
    })
  })

  it('lists the self-deploy cron with its mode, trial by default (#1188)', () => {
    expect(view({})['self-deploy']).toMatchObject({
      schedule: '*/10 * * * *',
      modes: [{ variable: 'FACTORY_SELF_DEPLOY_MODE', value: 'trial', source: 'default' }],
    })
  })
})
