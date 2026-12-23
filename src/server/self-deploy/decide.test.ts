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

  it('gates the oldest release that waits, and only one that holds the served commit', () => {
    const f = facts(
      release('v3', { gate: null }),
      release('v2', { gate: null }),
      release('v1', { gate: null, holds: false }),
    )
    expect(nextGate(f)?.tag).toBe('v2')
    expect(decideDeploy(f)).toMatchObject({ action: 'blocked', tag: 'v1' })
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

  it('does nothing over a read that failed', () => {
    const f = { ...facts(release('v1')), unread: 'could not list the releases: 502' }
    expect(decideDeploy(f)).toMatchObject({ action: 'blocked', tag: '', reason: f.unread })
    expect(nextGate({ ...f, releases: [release('v2', { gate: null })] })).toBeUndefined()
  })

  it('does not retry a failed gate or a deploy that already ran', () => {
    const f = facts(release('v2', { gate: 'failed' }), release('v1', { attempted: true }))
    expect(decideDeploy(f)).toEqual({ action: 'none', reason: 'pending' })
    expect(nextGate(f)).toBeUndefined()
  })

  it('says whether production serves the newest release or none was published', () => {
    expect(decideDeploy(facts())).toEqual({ action: 'none', reason: 'served' })
    expect(decideDeploy({ ...facts(), listed: false })).toEqual({
      action: 'none',
      reason: 'no_release',
    })
  })

  it('respects modes and concurrent claims', () => {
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
