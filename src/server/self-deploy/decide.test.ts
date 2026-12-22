import { describe, expect, it } from 'vitest'

import { BUSY_STAGES, decideSelfDeploy, type ReleaseFact, type SelfDeployFacts } from './decide'

const sha = (c: string) => c.repeat(40)
const SERVED = sha('0')

const release = (tag: string, c: string, round: ReleaseFact['round']): ReleaseFact => ({
  tag,
  sha: sha(c),
  round,
})

const facts = (over: Partial<SelfDeployFacts> = {}): SelfDeployFacts => ({
  releases: [release('v1.1.0', 'b', 'passed')],
  served: SERVED,
  servedIsAncestorOf: { [sha('b')]: true },
  attempted: {},
  inFlight: null,
  busy: [],
  ...over,
})

describe('which release production follows (#1188)', () => {
  it('deploys the newest release whose round passed, from the commit production serves', () => {
    expect(decideSelfDeploy(facts())).toEqual({
      kind: 'deploy',
      tag: 'v1.1.0',
      sha: sha('b'),
      before: SERVED,
      reason: 'v1.1.0 passed its dogfood round',
    })
  })

  it.each([
    ['found', /its dogfood round found problems/],
    ['incomplete', /its dogfood round ended incomplete/],
    ['running', /its dogfood round is still running/],
    [null, /it has no dogfood round/],
  ] as const)('never deploys a release whose round is %s, and says why', (round, why) => {
    const decision = decideSelfDeploy(facts({ releases: [release('v1.1.0', 'b', round)] }))
    expect(decision).toMatchObject({ kind: 'hold', code: 'not_passed', tag: 'v1.1.0' })
    expect(decision.reason).toMatch(why)
  })

  it('never deploys a release on the strength of a round that tested another commit', () => {
    const decision = decideSelfDeploy(
      facts({ releases: [{ tag: 'v1.1.0', sha: sha('b'), round: null, roundSha: sha('e') }] }),
    )
    expect(decision).toMatchObject({ kind: 'hold', code: 'not_passed', tag: 'v1.1.0' })
    expect(decision.reason).toMatch(/its dogfood round tested e+, not b+, the commit it delivered/)
  })

  it('holds when the factory has delivered no release', () => {
    expect(decideSelfDeploy(facts({ releases: [] }))).toMatchObject({
      kind: 'hold',
      code: 'no_release',
      tag: null,
    })
  })

  it('deploys only the newest passed release, never an older passed one', () => {
    const decision = decideSelfDeploy(
      facts({
        releases: [
          release('v1.3.0', 'd', 'passed'),
          release('v1.2.0', 'c', 'passed'),
          release('v1.1.0', 'b', 'passed'),
        ],
        servedIsAncestorOf: { [sha('d')]: true },
      }),
    )
    expect(decision).toMatchObject({ kind: 'deploy', tag: 'v1.3.0', sha: sha('d') })
  })

  it.each(['found', 'incomplete', 'running', null] as const)(
    'never deploys an older passed release while the newest one is %s: it is superseded',
    (round) => {
      const decision = decideSelfDeploy(
        facts({
          releases: [release('v1.2.0', 'c', round), release('v1.1.0', 'b', 'passed')],
          servedIsAncestorOf: { [sha('b')]: true, [sha('c')]: true },
        }),
      )
      expect(decision).toMatchObject({ kind: 'hold', code: 'not_passed', tag: 'v1.2.0' })
      expect(decision.reason).toMatch(/v1.1.0 passed, but a newer release supersedes it/)
    },
  )

  it('holds once production serves the release', () => {
    expect(decideSelfDeploy(facts({ served: sha('b') }))).toMatchObject({
      kind: 'hold',
      code: 'served',
      reason: 'production serves v1.1.0',
    })
  })

  it('never deploys a release older than the one production serves, whatever the delivery order says', () => {
    // Production serves v1.2.0's commit; v1.1.0 was delivered later but git says it does not contain it.
    const decision = decideSelfDeploy(
      facts({
        releases: [release('v1.1.0', 'b', 'passed'), release('v1.2.0', 'c', 'passed')],
        served: sha('c'),
        servedIsAncestorOf: { [sha('b')]: false },
      }),
    )
    expect(decision).toMatchObject({ kind: 'hold', code: 'older', tag: 'v1.1.0' })
    expect(decision.reason).toMatch(/does not contain c{12}, which production serves/)
  })

  it('needs git to vouch even when production serves an older release of the list', () => {
    const decision = decideSelfDeploy(
      facts({
        releases: [release('v1.2.0', 'c', 'passed'), release('v1.1.0', 'b', 'passed')],
        served: sha('b'),
        servedIsAncestorOf: {},
      }),
    )
    expect(decision).toMatchObject({ kind: 'hold', code: 'unknown_order', tag: 'v1.2.0' })
  })

  it('never deploys a release that diverged from the commit production serves', () => {
    expect(decideSelfDeploy(facts({ servedIsAncestorOf: { [sha('b')]: false } }))).toMatchObject({
      kind: 'hold',
      code: 'older',
    })
  })

  it('holds when git could not tell which of the two is newer', () => {
    expect(decideSelfDeploy(facts({ servedIsAncestorOf: {} }))).toMatchObject({
      kind: 'hold',
      code: 'unknown_order',
    })
    expect(decideSelfDeploy(facts({ servedIsAncestorOf: { [sha('b')]: null } }))).toMatchObject({
      kind: 'hold',
      code: 'unknown_order',
    })
  })

  it('holds when production does not say which commit it serves', () => {
    expect(decideSelfDeploy(facts({ served: null }))).toMatchObject({
      kind: 'hold',
      code: 'unknown_served',
    })
  })

  it('tries a release once: a failed or rolled back attempt is not tried again', () => {
    expect(decideSelfDeploy(facts({ attempted: { 'v1.1.0': 'rolled_back' } }))).toMatchObject({
      kind: 'hold',
      code: 'attempted',
    })
  })

  it('holds while another deploy has not ended', () => {
    expect(decideSelfDeploy(facts({ inFlight: { tag: 'v1.0.0' } }))).toMatchObject({
      kind: 'hold',
      code: 'in_flight',
    })
  })

  it.each(BUSY_STAGES)('waits while a task is in %s', (stage) => {
    const decision = decideSelfDeploy(facts({ busy: [{ taskId: 7, stage }] }))
    expect(decision).toMatchObject({ kind: 'hold', code: 'busy', tag: 'v1.1.0' })
    expect(decision.reason).toContain(stage)
  })
})
