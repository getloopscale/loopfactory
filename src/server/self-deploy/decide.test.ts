import { describe, it, expect } from 'vitest'
import {
  recordable,
  decideDeploy,
  nextGate,
  unitName,
  type DeployFacts,
  type Candidate,
} from './decide'

const release = (tag: string, over: Partial<Candidate> = {}): Candidate => ({
  tag,
  commit: tag,
  gate: 'passed',
  moved: false,
  attempted: false,
  holds: true,
  ...over,
})
// Newest first, as `deployFacts` gives them.
const facts = (...releases: Candidate[]): DeployFacts => ({
  mode: 'auto',
  served: 'base',
  deploying: false,
  gating: false,
  listed: true,
  lastId: 0,
  releases,
})

describe('production selection (#1306)', () => {
  it('chooses the newest passing descendant over a newer release whose gate is pending', () => {
    const f = facts(release('v3', { gate: null }), release('v2'), release('v1'))
    expect(decideDeploy(f)).toMatchObject({ action: 'deploy', tag: 'v2' })
    expect(nextGate(f)?.tag).toBe('v3')
  })

  it('gates the oldest pending release even when its history diverges', () => {
    const f = facts(
      release('v3', { gate: null }),
      release('v2', { gate: null }),
      release('v1', { gate: null, holds: false }),
    )
    expect(nextGate(f)?.tag).toBe('v1')
    expect(decideDeploy(f)).toMatchObject({ action: 'blocked', tag: 'v1' })
  })

  it('gates the oldest untested commit despite a previous production attempt', () => {
    const older = release('v1', { gate: null, attempted: true })
    const newer = release('v2', { gate: null })
    expect(nextGate(facts(newer, older))).toEqual(older)
    const after = facts(newer, { ...older, gate: 'passed' })
    expect(nextGate(after)).toEqual(newer)
    expect(decideDeploy(after)).toEqual({ action: 'none', reason: 'pending' })
  })

  it('gates a served release without deploying it again', () => {
    const current = release('v1', { commit: 'base', gate: null })
    expect(nextGate(facts(current))).toEqual(current)
    expect(decideDeploy(facts({ ...current, gate: 'passed' }))).toEqual({
      action: 'none',
      reason: 'served',
    })
  })

  it('never deploys a tag that moved after its gate passed', () => {
    const f = facts(release('v2', { gate: null, moved: true, holds: undefined }), release('v1'))
    expect(decideDeploy(f)).toMatchObject({ action: 'deploy', tag: 'v1' })
    expect(decideDeploy(facts(release('v2', { gate: null, moved: true })))).toMatchObject({
      action: 'blocked',
      tag: 'v2',
      reason: 'the tag moved after its gate passed',
    })
  })

  it('never deploys a release that is older than, or diverged from, the served commit', () => {
    expect(decideDeploy(facts(release('v2', { holds: false })))).toMatchObject({
      action: 'blocked',
      reason: expect.stringMatching(/older or its history diverged/),
    })
  })

  it('blocks deployment and skips staging when a read fails', () => {
    const f = { ...facts(release('v1')), unread: 'could not list the releases: 502' }
    expect(decideDeploy(f)).toMatchObject({ action: 'blocked', tag: '', reason: f.unread })
    expect(nextGate({ ...f, releases: [release('v2', { gate: null })] })).toBeUndefined()
  })

  it('does not retry a failed gate or a deploy that already ran', () => {
    const f = facts(release('v2', { gate: 'failed' }), release('v1', { attempted: true }))
    expect(decideDeploy(f)).toEqual({ action: 'none', reason: 'pending' })
    expect(nextGate(f)).toBeUndefined()
  })

  it('distinguishes an already served window from an empty tag listing', () => {
    expect(decideDeploy(facts(release('base')))).toEqual({ action: 'none', reason: 'served' })
    expect(decideDeploy({ ...facts(), listed: false })).toEqual({
      action: 'none',
      reason: 'no_release',
    })
  })

  it('deploys the newest release once its gate passed on the commit its tag points at', () => {
    const f = facts(release('v2'), release('v1'))
    expect(decideDeploy(f)).toEqual({
      action: 'deploy',
      tag: 'v2',
      commit: 'v2',
      reason: 'the staging gate of v2 passed',
    })
    expect(nextGate(f)).toBeUndefined()
  })

  it('blocks when the served commit is unknown, instead of guessing', () => {
    const f = {
      ...facts(release('v1')),
      served: null,
      unread: 'production does not say which commit it serves',
    }
    expect(decideDeploy(f)).toEqual({
      action: 'blocked',
      tag: '',
      commit: '',
      reason: 'production does not say which commit it serves',
    })
    expect(nextGate(f)).toBeUndefined()
  })

  it('never deploys a release whose gate failed, has not run, or whose ancestry was not read', () => {
    expect(decideDeploy(facts(release('v1', { gate: 'failed' }))).action).toBe('none')
    expect(decideDeploy(facts(release('v1', { gate: null }))).action).toBe('none')
    expect(decideDeploy(facts(release('v1', { holds: undefined }))).action).toBe('none')
  })

  it('records only in trial, does nothing when off, and nothing while a deploy runs', () => {
    const f = facts(release('v1'))
    expect(decideDeploy({ ...f, mode: 'trial' })).toEqual({
      action: 'trial',
      tag: 'v1',
      commit: 'v1',
      reason: 'trial: v1 would be deployed',
    })
    expect(decideDeploy({ ...f, mode: 'off' })).toEqual({ action: 'none', reason: 'off' })
    expect(decideDeploy({ ...f, deploying: true })).toEqual({ action: 'none', reason: 'deploying' })
    expect(nextGate({ ...facts(release('v1', { gate: null })), mode: 'off' })).toBeUndefined()
    expect(nextGate({ ...facts(release('v1', { gate: null })), deploying: true })).toBeUndefined()
  })

  it('suppresses new work while a gate or deploy is running', () => {
    const f = facts(release('v1'))
    expect(decideDeploy({ ...f, mode: 'trial' }).action).toBe('trial')
    expect(decideDeploy({ ...f, mode: 'off' }).action).toBe('none')
    expect(decideDeploy({ ...f, deploying: true }).action).toBe('none')
    expect(decideDeploy({ ...f, gating: true }).action).toBe('none')
    expect(nextGate({ ...facts(release('v1', { gate: null })), gating: true })).toBeUndefined()
  })
})

describe('records', () => {
  const blocked = { action: 'blocked' as const, tag: 'v1', commit: 'c', reason: 'r' }
  it('records a decision once, and again only when it changes', () => {
    const last = { tag: 'v1', outcome: 'blocked', reason: 'r', commitTarget: 'c' }
    expect(recordable(blocked, undefined)).toBe(true)
    expect(recordable(blocked, last)).toBe(false)
    expect(recordable({ ...blocked, reason: 'other' }, last)).toBe(true)
    expect(recordable({ ...blocked, commit: 'd' }, last)).toBe(true)
  })

  it('records nothing for a deploy, which has a row of its own', () => {
    expect(recordable({ ...blocked, action: 'deploy' }, undefined)).toBe(false)
  })

  it('names the unit after the tag, with only what a unit name may hold', () => {
    expect(unitName('v0.31.0')).toBe('aifactory-self-deploy-v0.31.0')
    expect(unitName('pre/x y')).toBe('aifactory-self-deploy-pre_x_y')
  })
})
