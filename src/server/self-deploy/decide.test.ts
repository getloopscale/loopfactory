import { describe, expect, it } from 'vitest'

import {
  BUSY_STAGES,
  decideDeploy,
  decideSkipped,
  recordable,
  unitName,
  type DeployFacts,
} from './decide'

const SERVED = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const MOVED = 'c'.repeat(40)

const facts = (over: Partial<DeployFacts> = {}): DeployFacts => ({
  mode: 'auto',
  release: { tag: 'v0.31.0', commit: TARGET },
  round: { state: 'passed', sha: TARGET },
  served: SERVED,
  releaseHoldsServed: true,
  skipped: null,
  busyTasks: [],
  deploying: false,
  attempted: false,
  ...over,
})

describe('decideDeploy (#1188)', () => {
  it('deploys the newest release once its round passed on the commit its tag points at', () => {
    expect(decideDeploy(facts())).toEqual({
      action: 'deploy',
      tag: 'v0.31.0',
      commit: TARGET,
      reason: 'the release check round of v0.31.0 passed',
    })
  })

  it('never deploys a release whose round found something, was incomplete, still runs or does not exist', () => {
    for (const state of ['found', 'incomplete', 'running'] as const) {
      const decision = decideDeploy(facts({ round: { state, sha: TARGET } }))
      expect(decision.action, state).toBe('blocked')
    }
    expect(decideDeploy(facts({ round: { state: 'found', sha: TARGET } }))).toMatchObject({
      reason: 'the release check round of v0.31.0 ended found, not passed',
    })
    expect(decideDeploy(facts({ round: { state: 'incomplete', sha: TARGET } }))).toMatchObject({
      reason: 'the release check round of v0.31.0 ended incomplete, not passed',
    })
    expect(decideDeploy(facts({ round: null }))).toMatchObject({
      action: 'blocked',
      reason: 'v0.31.0 has no release check round',
    })
  })

  it('never deploys a tag that moved after its round passed', () => {
    expect(
      decideDeploy(facts({ release: { tag: 'v0.31.0', commit: MOVED }, releaseHoldsServed: true })),
    ).toMatchObject({
      action: 'blocked',
      commit: MOVED,
      reason: 'v0.31.0 points at cccccccccccc, but its release check round passed on bbbbbbbbbbbb',
    })
  })

  it('never deploys a release that is older than, or diverged from, the commit production serves', () => {
    expect(decideDeploy(facts({ releaseHoldsServed: false }))).toMatchObject({
      action: 'blocked',
      reason: expect.stringMatching(
        /does not hold the commit production serves.*older or its history diverged/,
      ),
    })
  })

  it('blocks when the served commit or its history is unknown, instead of guessing', () => {
    expect(decideDeploy(facts({ served: null, releaseHoldsServed: null }))).toMatchObject({
      action: 'blocked',
      reason: expect.stringMatching(/does not say which commit/),
    })
    expect(decideDeploy(facts({ releaseHoldsServed: null }))).toMatchObject({
      action: 'blocked',
      reason: expect.stringMatching(/could not be read/),
    })
  })

  it('does nothing for a release production already serves', () => {
    expect(decideDeploy(facts({ served: TARGET }))).toEqual({ action: 'none', reason: 'served' })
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

describe('decideSkipped', () => {
  const older = { tag: 'v0.30.0', commit: MOVED }

  it('blocks an older passed release that a newer one came after, and never deploys it', () => {
    const f = facts({ round: null, skipped: older })
    expect(decideDeploy(f)).toMatchObject({ action: 'blocked', tag: 'v0.31.0' })
    expect(decideSkipped(f)).toEqual({
      action: 'blocked',
      tag: 'v0.30.0',
      commit: MOVED,
      reason:
        'its release check round passed, but v0.31.0 came after it: only the newest release is deployed',
    })
  })

  it('says nothing of a skipped release production serves, or when off', () => {
    expect(decideSkipped(facts({ skipped: older, served: MOVED }))).toBeUndefined()
    expect(decideSkipped(facts({ skipped: older, mode: 'off' }))).toBeUndefined()
    expect(decideSkipped(facts())).toBeUndefined()
  })
})

describe('recordable', () => {
  const blocked = decideDeploy(facts({ round: { state: 'found', sha: TARGET } }))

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
