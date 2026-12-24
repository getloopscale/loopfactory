import { expect, it } from 'vitest'
import { overlayAction } from '../factory/overlay-store'
it('accepts owner actions but never trusts caller-supplied identity, state or evaluation', () => {
  const body = {
    action: 'propose',
    mode: 'trial',
    change: { skills: [] },
    reason: 'Too much context',
    evidence: { tasks: [4], findings: [] },
  }
  expect(overlayAction.safeParse(body).success).toBe(true)
  for (const extra of [
    { proposer: 'specialist' },
    { state: 'kept' },
    { evaluatedAt: 'now' },
    { reason: ' ' },
    { mode: 'force' },
  ])
    expect(overlayAction.safeParse({ ...body, ...extra }).success).toBe(false)
  expect(overlayAction.safeParse({ action: 'undo', id: -1 }).success).toBe(false)
})
