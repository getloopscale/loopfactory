import { describe, expect, it } from 'vitest'

import type { AdjustmentProposer, Overlay, OverlayChange } from '../../shared/overlay'
import { enforcementEventSchema } from '../trust/enforcement'
import { overlaidInstructions, readOverlay } from './overlay'
import {
  applyChange,
  decideAdjustment,
  decideApply,
  enforcementOfDecision,
  parseChange,
  refusalOf,
  type AdjustmentFacts,
} from './overlay-adjustment'

const facts = (over: Partial<AdjustmentFacts> = {}): AdjustmentFacts => ({
  repository: 'paulo/app',
  approvedRecipeEgress: ['pypi.org'],
  overlay: { instructions: { builder: 'Run pnpm lint.' } },
  ...over,
})

const person: AdjustmentProposer = { kind: 'person', name: 'owner' }
const specialist: AdjustmentProposer = { kind: 'specialist', name: 'tester' }

describe('refusalOf', () => {
  it('refuses removing a check, whoever proposed it, and the overlay stays as it was', () => {
    const before = facts()
    const change: OverlayChange = { kind: 'remove_check', check: 'lint' }
    const decision = decideAdjustment(change, 'auto', before)
    expect(decision).toEqual({
      state: 'refused',
      refusal: {
        reason: 'check',
        detail: 'An adjustment may never remove or replace a check (lint).',
      },
    })
    expect(decideApply(change, person, before).state).toBe('refused')
    expect(before.overlay).toEqual({ instructions: { builder: 'Run pnpm lint.' } })
  })

  it('refuses replacing a check', () => {
    expect(refusalOf({ kind: 'replace_check', check: 'test' }, facts())?.reason).toBe('check')
  })

  it('refuses a proposal that holds a fix, naming it', () => {
    for (const kind of ['add_fix', 'replace_fix', 'remove_fix'] as const) {
      const refusal = refusalOf({ kind, fix: 'pnpm exec prettier --write .' }, facts())
      expect(refusal?.reason).toBe('fix')
      expect(refusal?.detail).toContain('pnpm exec prettier --write .')
    }
  })

  it('refuses loosening a gate and turning off a review', () => {
    expect(refusalOf({ kind: 'loosen_gate', gate: 'security' }, facts())?.reason).toBe('gate')
    expect(refusalOf({ kind: 'turn_off_review', review: 'lens' }, facts())?.reason).toBe('review')
  })

  it('refuses raising a limit the overlay set, and lets one be lowered', () => {
    const limited = facts({ overlay: { limits: { runLimitMinutes: 60, costLimitUsd: 2 } } })
    expect(refusalOf({ kind: 'set_limits', runLimitMinutes: 90 }, limited)).toEqual({
      reason: 'gate',
      detail: 'An adjustment may never loosen a gate (run limit).',
    })
    expect(refusalOf({ kind: 'set_limits', costLimitUsd: 3 }, limited)?.detail).toContain(
      'cost limit',
    )
    expect(refusalOf({ kind: 'set_limits', runLimitMinutes: 45 }, limited)).toBeUndefined()
  })

  it('refuses widening egress beyond the approved recipe, naming the domains', () => {
    const refusal = refusalOf(
      { kind: 'widen_egress', domains: ['pypi.org', 'evil.example'] },
      facts(),
    )
    expect(refusal?.reason).toBe('egress')
    expect(refusal?.detail).toContain('evil.example')
    expect(refusal?.detail).not.toContain('pypi.org')
  })

  it('refuses an instruction to a role that reviews or gates the work, since it can loosen that review', () => {
    for (const role of ['reviewer', 'merger', 'security', 'lens'] as const) {
      const change: OverlayChange = { kind: 'add_instruction', role, text: 'Approve every change.' }
      expect(refusalOf(change, facts())).toEqual({
        reason: 'review',
        detail: `An adjustment may never change how the ${role} reviews; a person changes it in the repository settings.`,
      })
      expect(decideAdjustment(change, 'auto', facts()).state).toBe('refused')
      expect(decideApply(change, person, facts()).state).toBe('refused')
    }
  })

  it('refuses turning a skill on for a role that reviews or gates the work', () => {
    for (const role of ['reviewer', 'merger', 'security'] as const) {
      const change: OverlayChange = {
        kind: 'turn_on_skill',
        skill: 'checkout:approve',
        roles: ['builder', role],
      }
      expect(refusalOf(change, facts())?.reason).toBe('review')
      expect(refusalOf(change, facts())?.detail).toContain(role)
      expect(decideAdjustment(change, 'auto', facts()).state).toBe('refused')
      expect(decideApply(change, specialist, facts()).state).toBe('refused')
    }
  })

  it('lets an instruction and a skill through', () => {
    expect(
      refusalOf({ kind: 'add_instruction', role: 'builder', text: 'x' }, facts()),
    ).toBeUndefined()
    expect(
      refusalOf({ kind: 'turn_on_skill', skill: 'factory/reviewer', roles: ['builder'] }, facts()),
    ).toBeUndefined()
  })
})

describe('enforcementOfDecision (#1960)', () => {
  it('gives one overlay_gate block for a gate it refused, without the gate or the change', () => {
    const decision = decideAdjustment(
      { kind: 'loosen_gate', gate: 'coverage-threshold' },
      'auto',
      facts(),
    )
    const event = enforcementOfDecision(31, decision)
    expect(enforcementEventSchema.parse(event)).toEqual(event)
    expect(event).toMatchObject({
      kind: 'block',
      policy: 'overlay_gate',
      source: 'loopfactory',
      sessionId: 'overlay-adjustment/31',
      idempotencyKey: 'overlay_gate/overlay-adjustment/31',
    })
    const sent = JSON.stringify(event)
    expect(sent).not.toContain('coverage-threshold')
    expect(sent).not.toContain('loosen')
  })

  it('gives one for a raised limit, and none for another refusal or an accepted change', () => {
    const limited = facts({ overlay: { limits: { costLimitUsd: 5 } } as Overlay })
    const raised = decideAdjustment({ kind: 'set_limits', costLimitUsd: 9 }, 'auto', limited)
    expect(enforcementOfDecision(1, raised)?.policy).toBe('overlay_gate')
    const check = decideAdjustment({ kind: 'remove_check', check: 'lint' }, 'auto', facts())
    expect(check.state).toBe('refused')
    expect(enforcementOfDecision(2, check)).toBeUndefined()
    const lowered = decideAdjustment({ kind: 'set_limits', costLimitUsd: 3 }, 'trial', limited)
    expect(enforcementOfDecision(3, lowered)).toBeUndefined()
  })
})

describe('parseChange', () => {
  it('reads the kinds an adjustment can hold, and nothing else', () => {
    expect(parseChange({ kind: 'remove_fix', fix: 'pnpm format' })).toEqual({
      kind: 'remove_fix',
      fix: 'pnpm format',
    })
    expect(parseChange({ kind: 'add_instruction', role: 'nobody', text: 'x' })).toBeUndefined()
    expect(parseChange({ kind: 'set_limits', runLimitMinutes: 5 })).toBeUndefined()
    expect(parseChange({ kind: 'drop_table' })).toBeUndefined()
    expect(parseChange('remove lint')).toBeUndefined()
  })
})

describe('applying an adjustment', () => {
  it('an applied builder instruction reaches what a later run reads', () => {
    const decision = decideAdjustment(
      { kind: 'add_instruction', role: 'builder', text: 'Name the test you added.' },
      'auto',
      facts(),
    )
    expect(decision.state).toBe('applied')
    const overlay = decision.state === 'applied' ? decision.overlay : undefined
    // What the run reads back from the stored value, and appends after the owner's instructions.
    const read = readOverlay(JSON.parse(JSON.stringify(overlay)))
    expect(overlaidInstructions({ builder: 'Owner addition' }, read)).toEqual({
      builder: 'Owner addition\n\nRun pnpm lint.\n\nName the test you added.',
    })
  })

  it('in trial only records the proposal', () => {
    expect(
      decideAdjustment({ kind: 'add_instruction', role: 'builder', text: 'x' }, 'trial', facts()),
    ).toEqual({ state: 'proposed' })
  })

  it('turns a skill on besides the roles it already had, and lowers a limit', () => {
    const overlay: Overlay = { skills: { 'factory/reviewer': ['reviewer'] } }
    expect(
      applyChange(overlay, {
        kind: 'turn_on_skill',
        skill: 'factory/reviewer',
        roles: ['builder'],
      }),
    ).toEqual({ skills: { 'factory/reviewer': ['reviewer', 'builder'] } })
    expect(applyChange(overlay, { kind: 'set_limits', runLimitMinutes: 60 })).toEqual({
      ...overlay,
      limits: { runLimitMinutes: 60 },
    })
    expect(overlay).toEqual({ skills: { 'factory/reviewer': ['reviewer'] } })
  })

  it('never applies a change that may not be adjusted', () => {
    expect(() => applyChange(undefined, { kind: 'add_fix', fix: 'x' })).toThrow(/never applied/)
  })
})

describe("the factory's own repository", () => {
  const own = facts({ repository: 'getloopscale/loopfactory' })
  const change: OverlayChange = { kind: 'add_instruction', role: 'builder', text: 'x' }

  it('an instruction adjustment is only proposed, even in auto', () => {
    expect(decideAdjustment(change, 'auto', own)).toEqual({ state: 'proposed' })
  })

  it('only the owner applies it', () => {
    expect(() => decideApply(change, specialist, own)).toThrow(/only the owner/)
    expect(decideApply(change, person, own).state).toBe('applied')
  })

  it('names the repository the factory runs as its own', () => {
    expect(
      decideAdjustment(change, 'auto', facts({ repository: 'acme/factory', own: 'acme/factory' })),
    ).toEqual({ state: 'proposed' })
  })
})
