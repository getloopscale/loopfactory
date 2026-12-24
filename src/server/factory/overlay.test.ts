import type { AdjustmentChange } from '../../shared/repository-overlay'
import { expect, it } from 'vitest'
import { appendInstructions, composeOverlay, proposalSchema, refusalReason } from './overlay'
import { withInstructions } from './role-instructions'

it('keeps factory and owner instructions and selects the requested role', () => {
  const config = composeOverlay({ egress: [] }, [
    { kind: 'instruction', role: 'builder', text: 'First' },
    { kind: 'instruction', role: 'builder', text: 'Second' },
    { kind: 'skill', role: 'planner', enabled: false },
    { kind: 'addFix', command: 'format' },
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
    evidence: { tasks: [], findings: [] },
  }
  expect(proposalSchema.safeParse(proposal).success).toBe(true)
  expect(proposalSchema.safeParse({ ...proposal, state: 'applied' }).success).toBe(false)
  expect(
    proposalSchema.safeParse({ ...proposal, change: { ...proposal.change, reviewer: false } })
      .success,
  ).toBe(false)
})
