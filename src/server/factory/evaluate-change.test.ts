import { it, expect } from 'vitest'
import { evaluationMode, evaluationReport } from './evaluate-change'

it('only enables automatic integration explicitly', () => {
  expect(['off', 'trial', 'auto', '', 'unknown'].map(evaluationMode)).toEqual([
    'off',
    'trial',
    'auto',
    'trial',
    'trial',
  ])
})
it('shows baseline comparison, refusals and cost notes', () => {
  const report = evaluationReport({
    passed: false,
    reasons: ['judge refused'],
    costNotes: ['cost was not compared'],
    comparison: {
      ok: false,
      reasons: ['judge refused'],
      costNotes: ['cost was not compared'],
      now: { cases: 3, passed: 2, meanCostUsd: 1, passRate: 1, meanDurationMs: 1 },
      before: { cases: 3, passed: 3, meanCostUsd: 1, passRate: 1, meanDurationMs: 1 },
      regressions: ['a'],
      improvements: [],
      unmeasured: [],
      pValue: 1,
    },
  })
  expect(report).toContain('2/3 cases against 3/3')
  expect(report).toContain('judge refused')
  expect(report).toContain('cost was not compared')
})
