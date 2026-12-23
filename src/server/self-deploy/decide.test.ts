import { describe, it, expect } from 'vitest'
import { decideDeploy, nextGate, unitName, type DeployFacts, type Candidate } from './decide'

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
  it('gates the oldest untested tag first', () => {
    expect(
      nextGate(
        facts(
          ...['v3', 'v2', 'v1'].map((tag) => release(tag, { checked: false, passed: undefined })),
        ),
      )?.tag,
    ).toBe('v1')
  })
  it('never crosses the served release or deploys over an unknown build', () => {
    const f = facts(release('base'), release('v1'))
    expect(decideDeploy(f).action).toBe('none')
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
