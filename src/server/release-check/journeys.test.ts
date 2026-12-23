import { describe, expect, it } from 'vitest'

import { journeyPrompt } from '../agents/prompts/release-check'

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

  describe('approving handed-over work', () => {
    const journey = JOURNEYS.find((j) => j.key === 'approve-handed-over-work')!
    const [pick, prepare, follow, read, approve] = journey.steps

    it('uses an existing test task with an unapproved pushed commit', () => {
      expect(pick).toMatch(/test repository.*handed over.*pushed commit.*awaiting approval/)
      expect(prepare).toMatch(/^Only if you found no such task/)
    })

    it('prepares work through panel chat before attempting approval in an empty inbox', () => {
      expect(pick).toContain('An empty inbox is normal')
      expect(prepare).toMatch(/panel chat.*open an issue.*enabled test repository.*start/)
      expect(prepare).toContain('owner decision')
      expect(follow).toMatch(/follow.*return to the inbox.*handed over.*pushed commit/)
      expect(follow).toMatch(/stop.*screenshot.*prevented/)
      const prompt = journeyPrompt(
        { url: 'https://staging.example', repositories: ['owner/test'] },
        journey,
      )
      expect(prompt).toContain(`2. ${prepare}\n3. ${follow}\n4. ${read}\n5. ${approve}`)
    })

    it('offers New job as an alternative only when there is no eligible handoff', () => {
      expect(prepare).toMatch(
        /Only if you found no such task.*Alternatively, open Engineering.*New job/,
      )
      expect(prepare).toMatch(/New job.*test repository.*Start now.*Create job/)
    })

    it('checks the handoff and commit before approval and still requires a merge', () => {
      expect(read).toMatch(/why it was handed over.*commit is pushed.*checks pass before approving/)
      expect(approve).toMatch(/Approve.*panel/)
      expect(journey.oracle).toMatch(/pull request is merged and the item leaves the inbox/)
    })
  })

  it('release delivered work they can create when none is awaiting release', () => {
    const journey = JOURNEYS.find((j) => j.key === 'release')!
    const [pick, request, follow] = journey.steps
    expect(pick).toMatch(/delivered task that offers a release request/)
    expect(pick).toMatch(/When there is none, open an issue/)
    expect(pick).toMatch(/enabled test repository with manual releases/)
    expect(pick).toMatch(/small, clear change/)
    expect(pick).toMatch(/label it `factory`/)
    expect(pick).toMatch(/follow it until the task is delivered and offers a release request/)
    expect(request).toMatch(/Ask for a release from the panel/)
    expect(follow).toMatch(/until the task is released/)
    expect(journey.oracle).toMatch(/new version tag on its release branch/)
    expect(journey.oracle).toMatch(/shown as released with that version/)
    expect(journey.oracle).toMatch(/issue is closed with a comment naming the version/)
  })
})
