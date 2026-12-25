import type { AdjustmentChange } from '../../shared/repository-overlay'
import { expect, it } from 'vitest'
import { appendInstructions, composeOverlay, proposalSchema, refusalReason } from './overlay'
import { withInstructions } from './role-instructions'

it('keeps factory and owner instructions and selects the requested role', () => {
  const config = composeOverlay({ egress: [], fixes: ['format'] }, [
    { kind: 'instruction', role: 'builder', text: 'First' },
    { kind: 'instruction', role: 'builder', text: 'Second' },
    { kind: 'skill', role: 'planner', enabled: false },
    { kind: 'runLimit', minutes: 45 },
    { kind: 'costLimit', usd: 8 },
  ])
  const settings = appendInstructions({ builder: 'Owner' }, config.instructions)
  expect(withInstructions(settings, 'builder', 'Factory')).toMatch(
    /^Factory[\s\S]+Owner\n\nFirst\n\nSecond$/,
  )
  expect(withInstructions(settings, 'reviewer', 'Review')).toBe('Review')
  expect(config).toMatchObject({
    fixes: ['format'],
    skills: { planner: false },
    runLimitMs: 2700000,
    costLimitUsd: 8,
  })
})

it('refuses a check removal, a disguised replacement and protected settings', () => {
  const config = { egress: [], checks: [{ name: 'lint', command: 'lint' }] }
  for (const change of [
    { kind: 'removeCheck', name: 'lint' },
    { kind: 'replaceCheck', name: 'lint' },
    { kind: 'addCheck', name: 'lint', command: 'true' },
    { kind: 'loosenGate' },
    { kind: 'disableReview' },
    { kind: 'egress', domains: ['example.org'] },
  ] satisfies AdjustmentChange[])
    expect(refusalReason(config, change)).toBeTruthy()
})
it('rejects attempts to set an adjustment state or arbitrary repository fields', () => {
  const proposal = {
    mode: 'auto',
    reason: 'check formatting',
    change: { kind: 'addCheck', name: 'format', command: 'check' },
    evidence: { tasks: [], findings: [1] },
  }
  expect(proposalSchema.safeParse(proposal).success).toBe(true)
  expect(proposalSchema.safeParse({ ...proposal, state: 'applied' }).success).toBe(false)
  expect(
    proposalSchema.safeParse({ ...proposal, change: { ...proposal.change, reviewer: false } })
      .success,
  ).toBe(false)
})

it('requires task or finding evidence at the owner boundary', () => {
  const fields = { mode: 'trial', reason: 'test', change: { kind: 'disableReview' } }
  expect(
    proposalSchema.safeParse({ ...fields, evidence: { tasks: [], findings: [] } }).success,
  ).toBe(false)
  expect(
    proposalSchema.safeParse({ ...fields, evidence: { tasks: [], findings: [1] } }).success,
  ).toBe(true)
})

it('allows a new test check unless it would shadow a mandatory test', () => {
  const change = { kind: 'addCheck' as const, name: 'test', command: 'test -f package.json' }
  expect(
    refusalReason({ egress: [], checks: [{ name: 'lint', command: 'make lint' }] }, change),
  ).toBeUndefined()
  expect(
    refusalReason({ egress: [], checks: [{ name: 'setup', command: 'npm ci' }] }, change),
  ).toBe('check_conflict')
  expect(
    refusalReason(
      { egress: [], checks: [{ name: 'test', command: 'npm ci' }] },
      { ...change, name: 'npm-test' },
    ),
  ).toBe('check_conflict')
})

it('only permits literal read-only file tests as additional checks', () => {
  for (const command of [
    'npm run lint',
    'make extra',
    'test -f a && echo b',
    'test -s ../a',
    'test -f $FILE',
    'test -d /tmp',
  ]) {
    expect(refusalReason({ egress: [] }, { kind: 'addCheck', name: 'extra', command })).toBe(
      'unsafe_check',
    )
  }
})

it('reserves integration check names for protected results', () => {
  const integrationChecks = [{ name: 'integration', command: 'make integration' }]
  expect(
    refusalReason(
      { egress: [], integrationChecks },
      {
        kind: 'addCheck',
        name: 'integration',
        command: 'test -s README.md',
      },
    ),
  ).toBe('check_conflict')
  expect(
    composeOverlay({ egress: [], integrationChecks }, [
      { kind: 'addCheck', name: 'integration', command: 'test -s README.md' },
    ]).extraChecks,
  ).toBeUndefined()
})
