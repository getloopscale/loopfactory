import { describe, expect, it } from 'vitest'

import { DECISIONS_JUDGE_MODEL } from '../scoring/decisions'
import { SCORERS } from '../scoring/scorers'

/** The scorers written by hand first: a scorer added later, on the panel included (#1102), changes none of these. */
const FIRST_KEYS = ['efficiency', 'task_compliance']
const FIRST = SCORERS.filter((s) => FIRST_KEYS.includes(s.key))
const first = <T extends { scorer: string }>(rows: T[]) =>
  rows.filter((r) => FIRST_KEYS.includes(r.scorer))
import { resolve } from '../scoring/settings'

import { agreementOf } from '../scoring/calibration'
import type { LatestCalibration } from '../scoring/calibration-store'
import type { LoopTraceRow } from '../scoring/looptrace-store'
import { judgeEvaluatorName, nativeEvaluatorName } from '../trace/evaluators'

import {
  TREND_DAYS,
  calibrationsOf,
  funnelOf,
  loopTraceScoresOf,
  loopTraceScoresReader,
  ratesOf,
  rulesOf,
} from './self-improvement-board'

const NOW = new Date('2026-11-30T12:00:00Z')

const verdict = (
  scorer: string,
  role: string,
  label: string,
  over: { proposalId?: number | null; costUsd?: number | null; createdAt?: Date } = {},
) => {
  const found = SCORERS.find((s) => s.key === scorer)?.labels.find((l) => l.value === label)
  if (!found) throw new Error(`no label ${label} in scorer ${scorer}`)
  return {
    scorer,
    role,
    label,
    judged: found.judged,
    failed: found.judged && found.score < 0.5,
    proposalId: over.proposalId ?? null,
    costUsd: over.costUsd === undefined ? 0.002 : over.costUsd,
    createdAt: over.createdAt ?? NOW,
  }
}

describe('ratesOf', () => {
  it('has one row per scorer and role it judges, with zeros where nothing was judged', () => {
    const rates = first(ratesOf([], NOW))
    expect(rates.map((r) => `${r.scorer}:${r.role}`)).toEqual([
      'efficiency:builder',
      'efficiency:merger',
      'task_compliance:builder',
    ])
    expect(rates[0]).toMatchObject({
      scorer: 'efficiency',
      title: 'Efficiency',
      role: 'builder',
      judged: 0,
      passed: 0,
      failed: 0,
      unclear: 0,
      waiting: 0,
      costUsd: 0,
    })
    expect(rates[0]?.labels.map((l) => [l.label, l.count])).toEqual([
      ['efficient', 0],
      ['minor_waste', 0],
      ['significant_waste', 0],
      ['severely_wasteful', 0],
      ['insufficient_evidence', 0],
    ])
  })

  it('counts what was judged, what the judge could not tell and the failures no proposal covers', () => {
    const [builder, merger] = ratesOf(
      [
        verdict('efficiency', 'builder', 'efficient'),
        verdict('efficiency', 'builder', 'significant_waste'),
        verdict('efficiency', 'builder', 'severely_wasteful', { proposalId: 3 }),
        verdict('efficiency', 'builder', 'insufficient_evidence', { costUsd: null }),
        verdict('efficiency', 'merger', 'minor_waste'),
        verdict('task_compliance', 'builder', 'non_compliant'),
      ],
      NOW,
    )
    expect(builder).toMatchObject({ judged: 3, passed: 1, failed: 2, unclear: 1, waiting: 1 })
    expect(builder?.costUsd).toBeCloseTo(0.006)
    expect(builder?.labels.map((l) => l.count)).toEqual([1, 0, 1, 1, 1])
    expect(merger).toMatchObject({ judged: 1, passed: 1, failed: 0, unclear: 0, waiting: 0 })
  })

  it('gives every one of the last days a point, oldest first, with what was judged on it', () => {
    const yesterday = new Date('2026-11-29T23:59:00Z')
    const [builder] = ratesOf(
      [
        verdict('efficiency', 'builder', 'efficient'),
        verdict('efficiency', 'builder', 'severely_wasteful', { createdAt: yesterday }),
        verdict('efficiency', 'builder', 'efficient', { createdAt: yesterday }),
        verdict('efficiency', 'builder', 'insufficient_evidence', { createdAt: yesterday }),
        verdict('efficiency', 'builder', 'efficient', {
          createdAt: new Date('2026-11-01T00:00:00Z'),
        }),
      ],
      NOW,
    )
    const days = builder?.days ?? []
    expect(days).toHaveLength(TREND_DAYS)
    expect(days[0]).toEqual({ day: '2026-11-17', judged: 0, passed: 0 })
    expect(days.slice(-2)).toEqual([
      { day: '2026-11-29', judged: 2, passed: 1 },
      { day: '2026-11-30', judged: 1, passed: 1 },
    ])
  })
})

describe('rulesOf', () => {
  it('says who each scorer judges and which labels pass, fail or count for nothing', () => {
    const rules = first(
      rulesOf(
        resolve(
          { scorers: { task_compliance: { enabled: false, sample: 35, model: 'other/judge' } } },
          { FACTORY_SCORER_MODEL: 'vendor/judge' },
        ),
      ),
    )
    expect(rules.map((r) => r.scorer)).toEqual(['efficiency', 'task_compliance'])
    expect(rules.map((r) => r.computed)).toEqual([false, false])
    const compliance = rules[1]
    expect(compliance).toMatchObject({
      roles: ['builder'],
      needsIssue: true,
      enabled: false,
      sample: 35,
      model: 'other/judge',
      modelChosen: true,
    })
    expect(rules[0]).toMatchObject({
      enabled: true,
      sample: 10,
      model: DECISIONS_JUDGE_MODEL,
      modelChosen: false,
      defaultModel: DECISIONS_JUDGE_MODEL,
    })
    expect('scorer' in (rules[0] ?? {}) && rules[0]?.scorer).toBe('efficiency')
    expect(compliance?.labels.map((l) => [l.label, l.judged, l.passes])).toEqual([
      ['fully_compliant', true, true],
      ['minor_deviation', true, true],
      ['partial', true, false],
      ['non_compliant', true, false],
      ['insufficient_evidence', false, false],
    ])
  })
})

describe('a scorer computed from history (#1947)', () => {
  const current = () => ({ judgeModel: 'judge/model', fingerprint: 'abc' })

  it('lists rework as computed and no longer lists verbosity', () => {
    const rules = rulesOf(resolve({}, {}))
    expect(rules.map((r) => [r.scorer, r.computed])).toEqual([
      ['efficiency', false],
      ['task_compliance', false],
      ['rework', true],
    ])
    expect(ratesOf([], NOW).some((r) => r.scorer === 'verbosity')).toBe(false)
  })

  it('gives rework no calibration row and no LoopTrace series', async () => {
    const rows = calibrationsOf({
      latest: new Map(),
      labelled: new Map(),
      running: new Set(),
      current,
      falsePassMax: 0.2,
    })
    expect(rows.map((r) => r.scorer)).toEqual(['efficiency', 'task_compliance'])
    const views = await loopTraceScoresOf({ read: undefined, current })
    expect(views.map((v) => v.scorer)).toEqual(['efficiency', 'task_compliance'])
  })
})

describe('funnelOf', () => {
  const passes = [
    { runId: 1, role: 'builder' as const },
    { runId: 2, role: 'reviewer' as const },
    { runId: 3, role: 'merger' as const },
  ]

  it('counts every pair a scorer may judge, and at a full sample the ones that have a verdict', () => {
    // builder: two scorers; reviewer: none; merger: efficiency.
    expect(funnelOf(passes, new Set(['1:efficiency']), () => 100, FIRST)).toEqual({
      passes: 3,
      pairs: 3,
      sampled: 3,
      judged: 1,
      pending: 2,
    })
  })

  it('samples each scorer at its own rate, and counts every pair whatever the rates', () => {
    expect(
      funnelOf(
        passes,
        new Set(['1:task_compliance']),
        (key) => (key === 'task_compliance' ? 100 : 0),
        FIRST,
      ),
    ).toEqual({ passes: 3, pairs: 3, sampled: 1, judged: 1, pending: 0 })
  })

  it('counts a task whose first pass ran before the window as a pair of the rework scorer, not as a pass (#1236)', () => {
    const rework = SCORERS.filter((s) => s.key === 'rework')
    const withTask = [
      ...passes,
      { runId: 0, role: 'builder' as const, finishedTask: true, taskOnly: true },
    ]
    expect(funnelOf(withTask, new Set(), () => 100, [...FIRST, ...rework])).toEqual({
      passes: 3,
      pairs: 4,
      sampled: 4,
      judged: 0,
      pending: 4,
    })
  })

  it('leaves out of the sample what the rate does not take, verdict or not', () => {
    expect(funnelOf(passes, new Set(['1:efficiency']), () => 0, FIRST)).toEqual({
      passes: 3,
      pairs: 3,
      sampled: 0,
      judged: 0,
      pending: 0,
    })
  })
})

describe('calibrationsOf (#1235)', () => {
  const efficiency = SCORERS.find((s) => s.key === 'efficiency')!
  const current = () => ({ judgeModel: 'judge/model', fingerprint: 'abc' })
  const latest = (over: Partial<LatestCalibration> = {}): LatestCalibration => ({
    id: 9,
    scorer: 'efficiency',
    judgeModel: 'judge/model',
    fingerprint: 'abc',
    createdAt: NOW,
    doneAt: NOW,
    drawnFailing: 2,
    drawnPassing: 1,
    agreement: agreementOf(efficiency, [
      { humanLabel: 'severely_wasteful', outcome: 'judged', judgeLabel: 'efficient' },
      { humanLabel: 'severely_wasteful', outcome: 'judged', judgeLabel: 'severely_wasteful' },
      { humanLabel: 'efficient', outcome: 'judged', judgeLabel: 'efficient' },
    ]),
    ...over,
  })

  it('gives every scorer a row, with its last run or none, and where it stands', () => {
    const rows = first(
      calibrationsOf({
        latest: new Map([['efficiency', latest()]]),
        labelled: new Map([['efficiency', 3]]),
        running: new Set(['task_compliance']),
        current,
        falsePassMax: 0.2,
      }),
    )
    expect(rows.map((r) => [r.scorer, r.status, r.labelled, r.running])).toEqual([
      ['efficiency', 'above_threshold', 3, false],
      ['task_compliance', 'never', 0, true],
    ])
    expect(rows[0]!.last).toMatchObject({
      id: 9,
      doneAt: NOW.toISOString(),
      entries: 3,
      humanFailed: 2,
      falsePasses: 1,
      falsePassRate: 0.5,
      // The set's prevalence and what the run drew go beside its agreement (#1826).
      prevalence: 2 / 3,
      drawnFailing: 2,
      drawnPassing: 1,
    })
    expect(rows[1]!.last).toBeNull()
  })

  it('calls a run within the threshold calibrated, and one for another model stale', () => {
    const at = (over: Partial<LatestCalibration>, max: number) =>
      calibrationsOf({
        latest: new Map([['efficiency', latest(over)]]),
        labelled: new Map(),
        running: new Set(),
        current,
        falsePassMax: max,
      })[0]!.status
    expect(at({}, 0.5)).toBe('calibrated')
    expect(at({ judgeModel: 'old/model' }, 0.5)).toBe('stale')
  })

  it("shows the native LoopTrace evaluator's calibration beside the exported one's, each by its own name (#1744)", () => {
    const row = (over: Partial<LoopTraceRow>): LoopTraceRow => ({
      id: 1,
      scorer: 'efficiency',
      judgeModel: 'judge/model',
      fingerprint: 'abc',
      outcome: 'answered',
      reason: '',
      fromAt: NOW,
      toAt: NOW,
      evaluatorId: 'ev',
      evaluatorName: judgeEvaluatorName('efficiency', current()),
      looptraceId: 'cal',
      judgeModelSeen: null,
      promptHashSeen: null,
      n: 40,
      abstained: 1,
      agreement: 0.9,
      kappa: 0.2,
      kappaStandardError: null,
      falsePassRate: 0.1,
      abstentionRate: 0.02,
      truncated: false,
      destination: null,
      createdAt: NOW,
      ...over,
    })
    const exported = row({})
    // LoopTrace's own judge calls a model, and says which.
    const native = row({
      id: 2,
      evaluatorName: nativeEvaluatorName('efficiency', current()),
      judgeModelSeen: 'gpt-6-luna',
      promptHashSeen: 'sha256:abc',
      kappa: 0.6,
    })
    const [efficiencyRow, compliance] = calibrationsOf({
      latest: new Map(),
      labelled: new Map(),
      running: new Set(),
      current,
      falsePassMax: 0.2,
      looptrace: new Map([['efficiency', { deciding: exported, newest: exported }]]),
      native: new Map([['efficiency', { deciding: native, newest: native }]]),
    })
    expect(efficiencyRow!.looptrace).toMatchObject({ status: 'low_agreement', kappa: 0.2 })
    expect(efficiencyRow!.looptraceNative).toMatchObject({ status: 'calibrated', kappa: 0.6 })
    expect(compliance!.looptraceNative).toBeNull()
  })

  it('says where each scorer is judged, and for how many days LoopTrace answered (#1746)', () => {
    const native: LoopTraceRow = {
      id: 2,
      scorer: 'efficiency',
      judgeModel: 'judge/model',
      fingerprint: 'abc',
      outcome: 'answered',
      reason: '',
      fromAt: NOW,
      toAt: NOW,
      evaluatorId: 'ev',
      evaluatorName: nativeEvaluatorName('efficiency', current()),
      looptraceId: 'cal',
      judgeModelSeen: 'gpt-6-luna',
      promptHashSeen: 'sha256:abc',
      n: 40,
      abstained: 1,
      agreement: 0.9,
      kappa: 0.6,
      kappaStandardError: null,
      falsePassRate: 0.1,
      abstentionRate: 0.02,
      truncated: false,
      destination: null,
      createdAt: NOW,
    }
    const days = (n: number) =>
      Array.from({ length: n }, (_, i) => new Date(NOW.getTime() - i * 86_400_000))
    const of = (over: { rate?: number; falsePassRate?: number; answered?: number }) =>
      calibrationsOf({
        latest: new Map(),
        labelled: new Map(),
        running: new Set(),
        current,
        falsePassMax: 0.2,
        native: new Map([
          [
            'efficiency',
            {
              deciding: native,
              newest: { ...native, falsePassRate: over.falsePassRate ?? 0.1 },
            },
          ],
        ]),
        answered: new Map([['efficiency', days(over.answered ?? 3)]]),
        rate: () => over.rate ?? 10,
        now: NOW,
      })
    const [efficiencyRow, compliance] = of({})
    expect(efficiencyRow).toMatchObject({ judgedBy: 'looptrace', loopTraceDays: 3 })
    expect(compliance).toMatchObject({ judgedBy: 'factory', loopTraceDays: 0 })
    expect(of({ answered: 20 })[0]).toMatchObject({ judgedBy: 'looptrace', loopTraceDays: 14 })
    expect(of({ rate: 0 })[0]).toMatchObject({ judgedBy: 'factory', loopTraceDays: 0 })
    expect(of({ falsePassRate: 0.5 })[0]).toMatchObject({ judgedBy: 'factory' })
  })
})

describe('loopTraceScoresOf (#1893)', () => {
  const judge = (scorer: string) => ({ judgeModel: `judge/${scorer}`, fingerprint: `fp-${scorer}` })
  const env = { FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:1/v1/lens' }
  const efficiency = judgeEvaluatorName('efficiency', judge('efficiency'))
  const point = (name: string, periodStart: string, sampleCount: number, avgScore?: number) => ({
    periodStart,
    name,
    sampleCount,
    ...(avgScore === undefined ? {} : { avgScore }),
    labels: { efficient: sampleCount },
  })

  it("returns LoopTrace's series for the scorer, only its current judge's evaluator, oldest first", async () => {
    const urls: URL[] = []
    // The fake LoopTrace: answers the series of every evaluator, the old judge's and the native one's among them.
    const send = (async (url: string) => {
      urls.push(new URL(url))
      return new Response(
        JSON.stringify({
          range: '7d',
          scores: [
            point(efficiency, '2026-11-30T00:00:00.000Z', 3),
            point(efficiency, '2026-11-29T00:00:00.000Z', 5, 0.8),
            point('efficiency_00000000', '2026-11-29T00:00:00.000Z', 9, 0.1),
            point(
              nativeEvaluatorName('efficiency', judge('efficiency')),
              '2026-11-29T00:00:00.000Z',
              2,
              1,
            ),
          ],
        }),
      )
    }) as typeof fetch
    const views = await loopTraceScoresOf({
      read: loopTraceScoresReader(env, send),
      current: judge,
      scorers: FIRST,
    })
    expect(urls).toHaveLength(1)
    expect(urls[0]!.pathname).toBe('/v1/lens/metrics/scores')
    expect(urls[0]!.searchParams.get('range')).toBe('7d')
    expect(views.map((v) => v.scorer)).toEqual(FIRST_KEYS)
    expect(views[0]).toEqual({
      scorer: 'efficiency',
      evaluator: efficiency,
      state: 'answered',
      reason: null,
      points: [
        {
          periodStart: '2026-11-29T00:00:00.000Z',
          samples: 5,
          avgScore: 0.8,
          labels: { efficient: 5 },
        },
        {
          periodStart: '2026-11-30T00:00:00.000Z',
          samples: 3,
          avgScore: null,
          labels: { efficient: 3 },
        },
      ],
    })
    expect(views[1]).toMatchObject({ scorer: 'task_compliance', state: 'answered', points: [] })
  })

  it('marks every series unknown, with why, when LoopTrace is not reached', async () => {
    const down = (async () => {
      throw new Error('connect ECONNREFUSED')
    }) as unknown as typeof fetch
    const views = await loopTraceScoresOf({
      read: loopTraceScoresReader(env, down),
      current: judge,
      scorers: FIRST,
    })
    expect(views.map((v) => v.state)).toEqual(['unknown', 'unknown'])
    expect(views[0]).toMatchObject({ evaluator: efficiency, points: [] })
    expect(views[0]!.reason).toMatch(/ECONNREFUSED/)

    const refused = (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
    const [first] = await loopTraceScoresOf({
      read: loopTraceScoresReader(env, refused),
      current: judge,
      scorers: FIRST,
    })
    expect(first).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/503/) })
  })

  it('marks every series unknown when the trace base is set wrong, and off without one', async () => {
    const wrong = await loopTraceScoresOf({
      read: loopTraceScoresReader({ FACTORY_TRACE_BASE_URL: 'http://example.com/v1/lens' }),
      current: judge,
      scorers: FIRST,
    })
    expect(wrong[0]).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/https/) })
    const off = await loopTraceScoresOf({
      read: loopTraceScoresReader({}),
      current: judge,
      scorers: FIRST,
    })
    expect(off.map((v) => v.state)).toEqual(['off', 'off'])
    expect(off[0]).toMatchObject({ reason: null, points: [] })
  })
})
