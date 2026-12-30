import { describe, expect, it } from 'vitest'

import { TASK_STAGES } from '../db/schema'
import type { Facts } from '../factory/transitions'

import { guideAvailability } from './guide-availability'

const at = (stage: string, more: Partial<Facts> = {}) =>
  guideAvailability({ stage, ...more } as Facts)

describe('guideAvailability', () => {
  it.each(['waiting', 'failed'])('refuses in %s with the reason', (stage) => {
    const view = at(stage)
    expect(view.available).toBe(false)
    expect(view.reason).toMatch(/done or was handed over/)
    expect(view.why).toBe('not_guidable')
  })
  it.each(['done', 'handoff'])('allows in %s', (stage) => {
    expect(at(stage)).toEqual({ available: true })
  })
  it('refuses integrated and resolved work', () => {
    expect(at('done', { mergedSha: 'a' })).toMatchObject({ available: false, why: 'merged' })
    expect(at('done', { resolvedSha: 'a' })).toMatchObject({ available: false, why: 'merged' })
  })
  it.each(['released', 'cancelled'])('names the refusal of a task that ended in %s', (stage) => {
    expect(at(stage).why).toBe('ended')
  })
  it('names the refusal of a task whose branch is gone', () => {
    expect(at('handoff', { branchGone: true }).why).toBe('no_branch')
  })

  // A refusal without a code would reach the panel in English, whatever its language (#1817).
  const variants: Partial<Facts>[] = [
    {},
    { mergedSha: 'a' },
    { resolvedSha: 'a' },
    { branchGone: true },
    { mergedSha: 'a', branchGone: true },
  ]
  it.each(TASK_STAGES)('gives every refusal in %s a code', (stage) => {
    for (const more of variants) {
      const view = at(stage, more)
      if (!view.available && view.reason) expect(view.why, JSON.stringify(more)).toBeDefined()
    }
  })
})
