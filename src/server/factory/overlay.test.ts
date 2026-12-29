import { describe, expect, it, vi } from 'vitest'

import type { SkillConfig } from '../../shared/skills'
import { overlaidInstructions, overlaidSkills, overlayRunLimitMs, readOverlay } from './overlay'

describe('readOverlay', () => {
  it('carries instructions, skills and limits', () => {
    const value = {
      instructions: { builder: 'Run pnpm lint.' },
      skills: { 'factory/reviewer': ['builder'] },
      limits: { runLimitMinutes: 60, costLimitUsd: 4.5 },
    }
    expect(readOverlay(value)).toEqual(value)
  })

  it('is no overlay when nothing is stored, or nothing is set', () => {
    expect(readOverlay(undefined)).toBeUndefined()
    expect(readOverlay(null)).toBeUndefined()
    expect(readOverlay({})).toBeUndefined()
  })

  it('is no overlay for a value that does not parse, so the run goes on as configured', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Checks and fixes stay the owner's: an overlay that names them is refused whole.
    expect(readOverlay({ checks: [{ name: 'x', command: 'true' }] })).toBeUndefined()
    expect(readOverlay({ limits: { runLimitMinutes: 5 } })).toBeUndefined()
    expect(readOverlay({ instructions: { builder: '' } })).toBeUndefined()
    expect(readOverlay({ instructions: { nobody: 'x' } })).toBeUndefined()
    expect(readOverlay('builder: x')).toBeUndefined()
    vi.restoreAllMocks()
  })
})

describe('overlaidInstructions', () => {
  it("appends the overlay's instruction after the owner's, never replacing it", () => {
    expect(
      overlaidInstructions(
        { builder: 'Owner addition', reviewer: 'Review addition' },
        { instructions: { builder: 'Overlay addition', planner: 'Plan overlay' } },
      ),
    ).toEqual({
      builder: 'Owner addition\n\nOverlay addition',
      reviewer: 'Review addition',
      planner: 'Plan overlay',
    })
  })

  it('leaves the instructions as they are with no overlay', () => {
    const base = { builder: 'Owner addition' }
    expect(overlaidInstructions(base, undefined)).toBe(base)
    expect(overlaidInstructions(undefined, undefined)).toEqual({})
  })
})

describe('overlaidSkills', () => {
  const config: SkillConfig = {
    version: 1,
    sources: [],
    assignments: {
      '*': { 'owner/skills//lint': ['reviewer'] },
      'paulo/app': { 'x//y': ['planner'] },
    },
  }

  it("adds the overlay's skills to the repository's assignments, keeping what is on", () => {
    const result = overlaidSkills(config, 'Paulo/App', {
      skills: {
        'owner/skills//lint': ['builder'],
        'x//y': ['builder'],
        'factory/reviewer': ['builder'],
        'checkout:.claude/skills/fmt': ['reviewer'],
      },
    })
    expect(result.assignments['paulo/app']).toEqual({
      'x//y': ['planner', 'builder'],
      'owner/skills//lint': ['reviewer', 'builder'],
      'factory/reviewer': ['reviewer', 'builder'],
      'checkout:.claude/skills/fmt': ['builder', 'reviewer'],
    })
    // Another repository and the global assignment are untouched.
    expect(result.assignments['*']).toEqual(config.assignments['*'])
  })

  it('is the same configuration with no overlay', () => {
    expect(overlaidSkills(config, 'paulo/app', undefined)).toBe(config)
  })
})

describe('overlayRunLimitMs', () => {
  it('is the limit in ms, or nothing', () => {
    expect(overlayRunLimitMs({ limits: { runLimitMinutes: 60 } })).toBe(3_600_000)
    expect(overlayRunLimitMs({ limits: { costLimitUsd: 2 } })).toBeUndefined()
    expect(overlayRunLimitMs(undefined)).toBeUndefined()
  })
})
