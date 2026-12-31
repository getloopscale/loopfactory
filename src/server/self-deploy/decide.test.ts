import { describe, it, expect } from 'vitest'
import { decideDeploy, unitName, type BusyTask, type Candidate } from './decide'
const version = (n: number, over: Partial<Candidate> = {}): Candidate => ({
  tag: 'v1.0.' + n,
  commit: String(n),
  gate: 'gate_passed',
  holdsServed: true,
  attempted: false,
  ...over,
})
const NOW = new Date('2026-12-31T00:00:00Z')
const LIMIT = 90 * 60_000
const idle = { busy: [], now: NOW, waitLimitMs: LIMIT }
const decide = (...releases: Candidate[]) =>
  decideDeploy({ mode: 'auto', served: '0', releases, ...idle })
it('takes the newest passed descendant ahead of pending and divergent versions', () => {
  expect(
    decide(
      version(5, { gate: undefined }),
      version(4, { holdsServed: false }),
      version(3),
      version(2),
    ),
  ).toMatchObject({ action: 'deploy', commit: '3' })
})
it('gates the oldest pending descendant without repeating failed gates or attempted deploys', () => {
  expect(
    decide(
      version(4, { gate: undefined }),
      version(3, { gate: undefined }),
      version(2, { gate: 'gate_failed' }),
      version(1, { attempted: true }),
      version(0),
    ),
  ).toMatchObject({ action: 'gate', commit: '3' })
})
it('skips the served commit and blocks divergent or previously attempted releases', () => {
  expect(decide(version(0)).action).toBe('none')
  expect(decide(version(1, { holdsServed: false })).action).toBe('blocked')
  expect(decide(version(2, { attempted: true })).action).toBe('blocked')
})
it('names the unit after the tag, with only what a unit name may hold', () => {
  expect(unitName('v1.2.3')).toBe('loopfactory-self-deploy-v1.2.3')
  expect(unitName('release/v1')).toBe('loopfactory-self-deploy-release_v1')
})

const pending = (n: number) => version(n, { gate: undefined })
const failed = (n: number) => version(n, { gate: 'gate_failed' })
const attempted = (n: number) => version(n, { attempted: true })
const trial = (...releases: Candidate[]) =>
  decideDeploy({ mode: 'trial', served: '0', releases, ...idle })

it('deploys the newest release whose current commit passed its gate', () => {
  const choice = decide(version(3), version(2), version(1))
  expect(choice).toMatchObject({ action: 'deploy', tag: 'v1.0.3', commit: '3' })
  expect(choice.reason).toContain('staging gate passed')
})

it('does nothing for a release production already serves', () => {
  expect(decide(version(0))).toEqual({ action: 'none', reason: 'served' })
  expect(decide(pending(0))).toEqual({ action: 'none', reason: 'served' })
  expect(trial(version(0))).toEqual({ action: 'none', reason: 'served' })
})

it('does nothing when there are no version tags', () => {
  expect(decide()).toEqual({ action: 'none', reason: 'no_release' })
  expect(trial()).toEqual({ action: 'none', reason: 'no_release' })
})

it('starts neither gates nor deployments when off', () => {
  const off = (...releases: Candidate[]) =>
    decideDeploy({ mode: 'off', served: '0', releases, ...idle })
  expect(off(version(1))).toEqual({ action: 'none', reason: 'off' })
  expect(off(pending(2), version(1))).toEqual({ action: 'none', reason: 'off' })
  expect(off(failed(3))).toEqual({ action: 'none', reason: 'off' })
})

it('selects the newest eligible passed version for a trial decision', () => {
  const choice = trial(attempted(4), failed(3), version(2), version(1))
  expect(choice).toMatchObject({ action: 'trial', tag: 'v1.0.2', commit: '2' })
  expect(choice.reason).toContain('Trial mode')
})

it('continues testing pending releases oldest first in trial', () => {
  expect(trial(pending(4), version(3), pending(2))).toMatchObject({ action: 'gate', commit: '2' })
  expect(trial(pending(4), version(3), failed(2))).toMatchObject({ action: 'gate', commit: '4' })
})

it('never deploys a release that is older than, or diverged from, the commit production serves', () => {
  const divergent = version(2, { holdsServed: false })
  expect(decide(divergent)).toMatchObject({
    action: 'blocked',
    tag: divergent.tag,
    commit: divergent.commit,
  })
  expect(decide(divergent).reason).toMatch(/older or its history diverged/)
  expect(trial(divergent).action).toBe('blocked')
})

it('does not gate a pending tag with incompatible history', () => {
  const incompatible = version(1, { gate: undefined, holdsServed: false })
  expect(decide(incompatible).action).toBe('blocked')
  expect(decide(pending(2), incompatible)).toMatchObject({ action: 'gate', commit: '2' })
})

it('does not deploy again a tag whose deploy already ran', () => {
  expect(decide(attempted(1))).toMatchObject({
    action: 'blocked',
    reason: expect.stringContaining('already ran'),
  })
  expect(trial(attempted(1)).action).toBe('blocked')
  expect(decide(attempted(2), version(1))).toMatchObject({ action: 'deploy', commit: '1' })
})

it('keeps a failed gate terminal for its commit while allowing other releases to progress', () => {
  expect(decide(failed(1))).toEqual({ action: 'none', reason: 'gate_failed' })
  expect(decide(failed(2), version(1))).toMatchObject({ action: 'deploy', commit: '1' })
  expect(decide(pending(2), failed(1))).toMatchObject({ action: 'gate', commit: '2' })
})

it('deploys a passed descendant while a newer release awaits its gate', () => {
  expect(decide(pending(2), version(1))).toMatchObject({
    action: 'deploy',
    tag: 'v1.0.1',
    commit: '1',
  })
  expect(decide(version(2), version(1))).toMatchObject({
    action: 'deploy',
    tag: 'v1.0.2',
    commit: '2',
  })
})

it('ignores a second tag for the served commit when selecting the next gate', () => {
  const alias = version(5, { commit: '0', gate: undefined })
  expect(decide(alias, version(0))).toEqual({ action: 'none', reason: 'served' })
  expect(decide(alias, pending(3), version(0))).toMatchObject({ action: 'gate', commit: '3' })
})

it('preserves semver window order when selecting a gate or a deployment', () => {
  const releases = [pending(3), pending(2), pending(1)]
  const before = structuredClone(releases)
  expect(decideDeploy({ mode: 'auto', served: '0', releases, ...idle })).toMatchObject({
    action: 'gate',
    commit: '1',
  })
  expect(releases).toEqual(before)
  releases[1] = version(2)
  const passed = structuredClone(releases)
  expect(decideDeploy({ mode: 'auto', served: '0', releases, ...idle })).toMatchObject({
    action: 'deploy',
    commit: '2',
  })
  expect(releases).toEqual(passed)
})

it('selects the same passing descendant in trial and auto when newer tags failed or diverged', () => {
  const candidates = [failed(4), version(3, { holdsServed: false }), version(2), version(1)]
  expect(decide(...candidates)).toMatchObject({ action: 'deploy', commit: '2' })
  expect(trial(...candidates)).toMatchObject({ action: 'trial', commit: '2' })
})

describe('waiting for busy runs (#1933)', () => {
  const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)
  const busyIn = (mode: 'auto' | 'trial', busy: BusyTask[], ...releases: Candidate[]) =>
    decideDeploy({ mode, served: '0', releases, busy, now: NOW, waitLimitMs: LIMIT })

  it('waits for a busy run before the limit, naming the task', () => {
    const choice = busyIn('auto', [{ id: 3281, stage: 'build' }], version(1, { passedAt: ago(30) }))
    expect(choice).toMatchObject({ action: 'waiting', commit: '1', tasks: [3281] })
    expect(choice.reason).toMatch(/^waiting_for_runs: tasks 3281 are in build/)
  })

  it('deploys once the oldest passed release waited the limit, even with a busy run', () => {
    expect(
      busyIn('auto', [{ id: 3281, stage: 'build' }], version(1, { passedAt: ago(90) })),
    ).toMatchObject({ action: 'deploy', commit: '1' })
    expect(
      busyIn(
        'auto',
        [{ id: 3281, stage: 'build' }],
        version(2, { passedAt: ago(5) }),
        version(1, { passedAt: ago(120) }),
      ),
    ).toMatchObject({ action: 'deploy', commit: '2' })
  })

  it('two passed releases during a busy run end in one deploy of the newest once the run ends', () => {
    const busy: BusyTask[] = [{ id: 7, stage: 'verify' }]
    const first = version(1, { passedAt: ago(20) })
    expect(busyIn('auto', busy, first)).toMatchObject({ action: 'waiting', commit: '1' })
    const second = version(2, { passedAt: ago(5) })
    expect(busyIn('auto', busy, second, first)).toMatchObject({
      action: 'waiting',
      commit: '2',
      tasks: [7],
    })
    expect(busyIn('auto', [], second, first)).toMatchObject({ action: 'deploy', commit: '2' })
  })

  it('gates a pending release while a deploy waits for runs', () => {
    expect(
      busyIn('auto', [{ id: 7, stage: 'review' }], pending(2), version(1, { passedAt: ago(5) })),
    ).toMatchObject({ action: 'gate', commit: '2' })
  })

  it('keeps trial unchanged while runs are busy', () => {
    expect(
      busyIn('trial', [{ id: 7, stage: 'build' }], version(1, { passedAt: ago(5) })),
    ).toMatchObject({ action: 'trial', commit: '1' })
  })
})
