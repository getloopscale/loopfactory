import { describe, expect, it } from 'vitest'

import { JOURNEYS } from './journeys'

describe('the journeys of a release check round', () => {
  it('have keys a signature can be made from, each used once', () => {
    const keys = JOURNEYS.map((j) => j.key)
    expect(keys.filter((key) => !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(key))).toEqual([])
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('each say what the user does and what the user must see', () => {
    expect(JOURNEYS.filter((j) => j.steps.length === 0 || j.oracle.trim() === '')).toEqual([])
  })

  it('never send the user to the code, the database or a shell', () => {
    const inside = /\b(src\/|database|sql|ssh|shell|source file|stage_event)\b/i
    expect(
      JOURNEYS.filter((j) => inside.test([...j.steps, j.oracle].join(' '))).map((j) => j.key),
    ).toEqual([])
  })

  it('send work back on a task it can make itself, never one already delivered', () => {
    const journey = JOURNEYS.find((j) => j.key === 'send-work-back')!
    const [pick] = journey.steps
    expect(pick).toMatch(/handed over/)
    expect(pick).toMatch(/label it `factory`/)
    expect(pick).not.toMatch(/delivered/i)
    expect(journey.oracle).toMatch(/runs again with the note/)
  })

  it('start a new job only when the inbox has no eligible handoff to approve', () => {
    const journey = JOURNEYS.find((j) => j.key === 'approve-handed-over-work')!
    const [pick, setup, read, approve] = journey.steps
    expect(pick).toMatch(/test repository/)
    expect(pick).toMatch(/handed over/)
    expect(pick).toMatch(/pushed commit/)
    expect(setup).toMatch(/If no such task.*Engineering.*New job/)
    expect(setup).toMatch(/test repository.*Start now.*Create job/)
    expect(setup).toMatch(/Follow that task.*inbox.*handed over.*pushed commit/)
    expect(read).toMatch(/commit is pushed/)
    expect(read).toMatch(/checks pass before approving/)
    expect(approve).toMatch(/Approve/)
    expect(journey.oracle).toMatch(/pull request is merged and the item leaves the inbox/)
  })
})
