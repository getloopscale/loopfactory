import { describe, expect, it } from 'vitest'

import { BUSY_STAGES, decideDeploy, recordable, unitName, type DeployFacts } from './decide'

const SERVED = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)

const facts = (over: Partial<DeployFacts> = {}): DeployFacts => ({
  mode: 'auto',
  release: { tag: 'v0.31.0', commit: TARGET },
  round: 'passed',
  served: SERVED,
  servedHoldsRelease: false,
  busyTasks: [],
  deploying: false,
  attempted: false,
  ...over,
})

describe('decideDeploy (#1188)', () => {
  it('deploys the newest release once its round passed', () => {
    expect(decideDeploy(facts())).toEqual({
      action: 'deploy',
      tag: 'v0.31.0',
      commit: TARGET,
      reason: 'the release check round of v0.31.0 passed',
    })
  })

  it('never deploys a release whose round found something, was incomplete, still runs or does not exist', () => {
    for (const round of ['found', 'incomplete', 'running', null] as const) {
      const decision = decideDeploy(facts({ round }))
      expect(decision.action, String(round)).toBe('blocked')
      expect('reason' in decision && decision.reason).toMatch(/v0\.31\.0/)
    }
    expect(decideDeploy(facts({ round: 'found' }))).toMatchObject({
      reason: 'the release check round of v0.31.0 ended found, not passed',
    })
    expect(decideDeploy(facts({ round: null }))).toMatchObject({
      reason: 'v0.31.0 has no release check round',
    })
  })

  it('never deploys a release older than the commit production serves', () => {
    expect(decideDeploy(facts({ servedHoldsRelease: true }))).toMatchObject({
      action: 'blocked',
      reason: expect.stringMatching(/is not newer than the commit production serves/),
    })
  })

  it('does not deploy an older passed release when a newer one has no passed round: only the newest counts', () => {
    // `deployFacts` gives only the newest release; its own round is what is asked.
    expect(
      decideDeploy(facts({ release: { tag: 'v0.32.0', commit: TARGET }, round: null })),
    ).toMatchObject({ action: 'blocked', tag: 'v0.32.0' })
  })

  it('does nothing for a release production already serves', () => {
    expect(decideDeploy(facts({ served: TARGET }))).toEqual({ action: 'none', reason: 'served' })
  })

  it('blocks when the served commit or its history is unknown, instead of guessing', () => {
    expect(decideDeploy(facts({ served: null, servedHoldsRelease: null }))).toMatchObject({
      action: 'blocked',
      reason: expect.stringMatching(/does not say which commit/),
    })
    expect(decideDeploy(facts({ servedHoldsRelease: null }))).toMatchObject({
      action: 'blocked',
      reason: expect.stringMatching(/could not be read/),
    })
  })

  it('waits while a task is in sandbox, build, push, verify, review or pr', () => {
    for (const stage of ['sandbox', 'build', 'push', 'verify', 'review', 'pr'])
      expect(BUSY_STAGES as readonly string[]).toContain(stage)
    expect(decideDeploy(facts({ busyTasks: [7, 9] }))).toMatchObject({
      action: 'wait',
      reason: expect.stringMatching(/#7, #9/),
    })
  })

  it('records only in trial, does nothing when off, and nothing while a deploy runs', () => {
    expect(decideDeploy(facts({ mode: 'trial' }))).toMatchObject({
      action: 'trial',
      tag: 'v0.31.0',
    })
    expect(decideDeploy(facts({ mode: 'off' }))).toEqual({ action: 'none', reason: 'off' })
    expect(decideDeploy(facts({ deploying: true }))).toEqual({
      action: 'none',
      reason: 'deploying',
    })
    expect(decideDeploy(facts({ release: null }))).toEqual({ action: 'none', reason: 'no_release' })
  })

  it('does not deploy again a tag whose deploy already ran', () => {
    expect(decideDeploy(facts({ attempted: true }))).toMatchObject({ action: 'blocked' })
  })
})

describe('recordable', () => {
  const blocked = decideDeploy(facts({ round: 'found' }))

  it('records a decision once, and again only when it changes', () => {
    expect(recordable(blocked, undefined)).toEqual({
      outcome: 'blocked',
      reason: 'the release check round of v0.31.0 ended found, not passed',
    })
    expect(
      recordable(blocked, {
        tag: 'v0.31.0',
        outcome: 'blocked',
        reason: (blocked as { reason: string }).reason,
      }),
    ).toBeUndefined()
    expect(recordable(blocked, { tag: 'v0.31.0', outcome: 'waiting', reason: 'x' })).toBeDefined()
  })

  it('takes a wait with other tasks for the same wait', () => {
    const wait = decideDeploy(facts({ busyTasks: [3] }))
    expect(
      recordable(wait, { tag: 'v0.31.0', outcome: 'waiting', reason: 'tasks #1 are running' }),
    ).toBeUndefined()
  })

  it('records nothing for a deploy, which has a row of its own', () => {
    expect(recordable(decideDeploy(facts()), undefined)).toBeUndefined()
  })
})

it('names the unit after the tag, with only what a unit name may hold', () => {
  expect(unitName('v1.2.3')).toBe('aifactory-self-deploy-v1.2.3')
  expect(unitName('release/v1')).toBe('aifactory-self-deploy-release_v1')
})
