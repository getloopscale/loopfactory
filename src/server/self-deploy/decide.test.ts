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
  checked: true,
  passed: tag,
  attempted: false,
  holds: true,
  ...over,
})
const facts = (...releases: Candidate[]): DeployFacts => ({
  mode: 'auto',
  served: 'base',
  deploying: false,
  gating: false,
  lastId: 0,
  releases,
})

describe('production selection', () => {
  it('chooses the newest passing release while a newer tag is waiting', () => {
    const f = facts(
      release('v3', { passed: undefined, checked: false }),
      release('v2'),
      release('v1'),
    )
    expect(decideDeploy(f)).toMatchObject({ action: 'deploy', tag: 'v2' })
    expect(nextGate(f)?.tag).toBe('v3')
  })
  it.each([
    { holds: false },
    { holds: null },
    { passed: 'different' },
    { attempted: true },
    { passed: undefined },
  ])('skips an ineligible release %o', (over) => {
    expect(decideDeploy(facts(release('v2', over), release('v1')))).toMatchObject({
      action: 'deploy',
      tag: 'v1',
    })
    expect(decideDeploy(facts(release('v2', over))).action).not.toBe('deploy')
  })
  it('gates earlier releases and keeps passed commits eligible while an intermediate tag is unresolved', () => {
    const pending = (tag: string) => release(tag, { checked: false, passed: undefined })
    const f = {
      ...facts(pending('v4'), pending('v2'), release('v1')),
      unresolved: { tag: 'v3', newerCount: 1 },
    }
    expect(nextGate(f)?.tag).toBe('v2')
    expect(decideDeploy(f)).toMatchObject({ action: 'deploy', tag: 'v1' })
    const waiting = { ...f, releases: [pending('v4')] }
    expect(nextGate(waiting)).toBeUndefined()
    expect(decideDeploy(waiting)).toEqual({ action: 'none', reason: 'unresolved' })
  })
  it('gates the oldest untested tag first', () => {
    expect(
      nextGate(
        facts(
          ...['v3', 'v2', 'v1'].map((tag) => release(tag, { checked: false, passed: undefined })),
        ),
      )?.tag,
    ).toBe('v1')
  })
  it('skips a newer alias of the served release and blocks deployment over an unknown build', () => {
    const f = facts(release('base'), release('v1'))
    expect(decideDeploy(f)).toMatchObject({ action: 'deploy', tag: 'v1' })
    expect(decideDeploy({ ...f, served: null }).action).toBe('blocked')
  })
  it('respects modes and concurrent claims', () => {
    const f = facts(release('v1'))
    expect(decideDeploy({ ...f, mode: 'trial' }).action).toBe('trial')
    expect(decideDeploy({ ...f, mode: 'off' }).action).toBe('none')
    expect(decideDeploy({ ...f, deploying: true }).action).toBe('none')
    expect(decideDeploy({ ...f, gating: true }).action).toBe('none')
  })
  it('sanitizes the systemd unit', () =>
    expect(unitName('release/v1')).toBe('aifactory-self-deploy-release_v1'))
})

describe('release safeguards', () => {
  const passing = facts(release('v1'))
  const pending = release('v2', { passed: undefined, checked: false })
  it('deploys the newest release once its gate passed on the commit its tag points at', () => {
    expect(decideDeploy(facts(release('v2'), release('v1')))).toEqual({
      action: 'deploy',
      tag: 'v2',
      commit: 'v2',
      reason: 'the staging gate of v2 passed',
    })
    expect(nextGate(passing)).toBeUndefined()
  })
  it('never deploys a tag that moved after its gate passed', () => {
    const moved = facts(release('v1', { commit: 'other' }))
    expect(decideDeploy(moved)).toMatchObject({
      action: 'blocked',
      reason: 'the tag moved after its gate passed',
    })
    expect(nextGate(moved)).toBeUndefined()
  })
  it('never deploys a release that is older than, or diverged from, the commit production serves', () => {
    expect(decideDeploy(facts(release('v1', { holds: false })))).toMatchObject({
      action: 'blocked',
      reason: expect.stringContaining('diverged'),
    })
  })
  it('blocks when the served commit or its history is unknown, instead of guessing', () => {
    expect(decideDeploy({ ...passing, served: null })).toMatchObject({
      action: 'blocked',
      reason: expect.stringContaining('does not say'),
    })
    expect(decideDeploy(facts(release('v1', { holds: null })))).toMatchObject({
      action: 'blocked',
      reason: expect.stringContaining('ancestry'),
    })
    expect(nextGate({ ...facts(pending), served: null })).toBeUndefined()
  })
  it('does nothing for a release production already serves', () => {
    expect(decideDeploy(facts(release('base')))).toEqual({ action: 'none', reason: 'served' })
    expect(nextGate(facts({ ...pending, commit: 'base' }))).toBeUndefined()
  })
  it('does not deploy again a tag whose deploy already ran', () => {
    expect(decideDeploy(facts(release('v1', { attempted: true }))).action).toBe('none')
    expect(nextGate(facts({ ...pending, attempted: true }))).toBeUndefined()
  })
  it('does not retry a failed gate or mistake it for a pending gate', () => {
    const failed = facts({ ...pending, checked: true })
    expect(nextGate(failed)).toBeUndefined()
    expect(decideDeploy(failed).action).toBe('none')
    expect(nextGate(facts(pending))).toEqual(pending)
    expect(decideDeploy(facts(pending)).action).toBe('none')
  })
  it('does nothing without a release', () => {
    expect(decideDeploy(facts())).toEqual({ action: 'none', reason: 'no_release' })
    expect(nextGate(facts())).toBeUndefined()
  })
  it('records only in trial, does nothing when off, and nothing while a deploy runs', () => {
    const f = facts(pending, release('v1'))
    expect(decideDeploy({ ...f, mode: 'trial' })).toMatchObject({
      action: 'trial',
      tag: 'v1',
      reason: 'trial: v1 would be deployed',
    })
    expect(nextGate({ ...f, mode: 'trial' })).toEqual(pending)
    expect(decideDeploy({ ...f, mode: 'off' })).toEqual({ action: 'none', reason: 'off' })
    expect(nextGate({ ...f, mode: 'off' })).toBeUndefined()
    expect(decideDeploy({ ...f, deploying: true })).toEqual({ action: 'none', reason: 'deploying' })
    expect(nextGate({ ...f, deploying: true })).toBeUndefined()
  })
  it('does not claim a second gate or deploy while another gate runs', () => {
    const f = { ...facts(pending, release('v1')), gating: true }
    expect(decideDeploy(f)).toEqual({ action: 'none', reason: 'gating' })
    expect(nextGate(f)).toBeUndefined()
  })
  it('records a decision once, and again only when it changes', () => {
    const d = decideDeploy(facts(release('v1', { holds: false })))
    const last = { outcome: 'blocked', reason: d.reason, commitTarget: 'v1', tag: 'v1' }
    expect(recordable(d, undefined)).toBe(true)
    expect(recordable(d, last)).toBe(false)
    expect(recordable(d, { ...last, reason: 'different' })).toBe(true)
    expect(recordable(d, { ...last, commitTarget: 'different' })).toBe(true)
    expect(recordable(d, { ...last, outcome: 'trial' })).toBe(true)
    expect(recordable(d, { ...last, tag: 'v2' })).toBe(true)
  })
  it('records nothing for a deploy, which has a row of its own', () => {
    expect(recordable(decideDeploy(passing), undefined)).toBe(false)
    expect(recordable(decideDeploy(facts()), undefined)).toBe(false)
  })
  it('names the unit after the tag, with only what a unit name may hold', () => {
    expect(unitName('v1.2.3')).toBe('aifactory-self-deploy-v1.2.3')
    expect(unitName('owner/v1 @')).toBe('aifactory-self-deploy-owner_v1__')
  })
})
