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

  it('approve handed-over work it can make itself when the inbox has none', () => {
    const journey = JOURNEYS.find((j) => j.key === 'approve-handed-over-work')!
    const [pick, read, approve] = journey.steps
    expect(pick).toMatch(/handed over/)
    expect(pick).toMatch(/pushed commit/)
    expect(pick).toMatch(/When there is none/)
    expect(pick).toMatch(/label it `factory`/)
    expect(read).toMatch(/checks pass before approving/)
    expect(approve).toMatch(/Approve/)
    expect(journey.oracle).toMatch(/pull request is merged and the item leaves the inbox/)
  })

  const release = JOURNEYS.find((j) => j.key === 'release')!

  it('release uses existing delivered work when available', () => {
    expect(release.steps[0]).toMatch(
      /Engineering.*select All.*Awaiting release.*delivered task.*test repository.*Open it/,
    )
  })

  it('release creates its own delivered work when none is waiting', () => {
    const [pick] = release.steps
    expect(pick).toMatch(/When there is none.*New job.*enabled test repository/)
    expect(pick).toContain('manual release')
    expect(pick).toMatch(/Start now.*follow.*integrated.*Awaiting release.*open it/)
  })

  it('release preserves its release steps and success criteria', () => {
    const [, request, follow] = release.steps
    expect(request).toContain('Ask for a release from the panel')
    expect(follow).toContain('until the task is released')
    expect(release.oracle).toContain('new version tag on its release branch')
    expect(release.oracle).toContain('released with that version')
    expect(release.oracle).toContain('issue is closed with a comment naming the version')
  })
})
