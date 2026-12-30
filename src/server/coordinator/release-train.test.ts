import { describe, expect, it } from 'vitest'

import { readOf, unread, type Read } from '../factory/doctor'

import {
  attemptDue,
  awaitsRun,
  bumpFor,
  COORDINATOR_ACTOR,
  passingRefusal,
  PUBLICATION_STALL_MS,
  recognisePublicationStall,
  recogniseRelease,
  releaseFixesRed,
  failingNames,
  needsRecovery,
  type RedRecovery,
  trainHolds,
  type RepositoryReleaseFacts,
  type WaitingPublication,
} from './release-train'

const HEAD = 'dev1234567890'

const facts = (over: Partial<RepositoryReleaseFacts> = {}): RepositoryReleaseFacts => ({
  repository: 'paulo/app',
  mode: 'auto',
  releasable: [
    { taskId: 4, issueNumber: 40 },
    { taskId: 6, issueNumber: 60 },
  ],
  inFlight: undefined,
  branch: { state: 'green', detail: '' },
  head: readOf(HEAD),
  ahead: 2,
  attempts: [],
  labels: readOf([
    { issue: 40, labels: ['factory'] },
    { issue: 60, labels: ['factory', 'bug'] },
  ]),
  ...over,
})

/** A publication that waits, with what its Version Packages pull request says of its stall. */
const waitingPublication = (stalled: Read<string | undefined>): WaitingPublication => ({
  id: 52,
  taskId: 6,
  startedAt: '2026-11-19T02:07:00Z',
  detail: null,
  stalled,
})

describe('the bump of a release', () => {
  it('is patch when no issue is a feature or breaking', () => {
    expect(bumpFor([])).toBe('patch')
    expect(bumpFor([['bug'], ['factory'], []])).toBe('patch')
  })

  it('is minor when one issue is a feature, whichever label says so', () => {
    expect(bumpFor([['bug'], ['enhancement']])).toBe('minor')
    expect(bumpFor([['feature']])).toBe('minor')
    expect(bumpFor([['Enhancement']])).toBe('minor')
  })

  it('is major only when an issue carries the breaking label', () => {
    expect(bumpFor([['bug'], ['breaking']])).toBe('major')
    expect(bumpFor([['enhancement', 'Breaking']])).toBe('major')
  })

  it('is never major without the breaking label, whatever else the labels say', () => {
    const labels = [
      ['major'],
      ['breaking-change'],
      ['enhancement'],
      ['semver:major'],
      ['not breaking'],
    ]
    expect(bumpFor(labels)).toBe('minor')
  })
})

describe('a refusal whose cause can end by itself', () => {
  it('is checks that never reported, or that are still expected or running', () => {
    expect(
      passingRefusal(
        'the required check CI never reported on abc1234: it must run on pull requests into main',
      ),
    ).toBe(true)
    expect(
      passingRefusal(
        'GitHub did not merge it: GitHub answered 405 merging o/r#3: Required status check "CI" is expected.',
      ),
    ).toBe(true)
    expect(
      passingRefusal('GitHub did not merge it: 2 of 2 required status checks are in progress.'),
    ).toBe(true)
    expect(
      passingRefusal('a release of paulo/app already waits for the checks of https://x/pull/3'),
    ).toBe(true)
  })

  it('is a server error of GitHub, which says nothing about the release', () => {
    expect(
      passingRefusal(
        'GitHub did not merge it: GitHub answered 502 merging o/r#3: {\n  "message": "Server Error"\n}',
      ),
    ).toBe(true)
    expect(
      passingRefusal('GitHub did not merge it: GitHub answered 503 merging o/r#3: unavailable'),
    ).toBe(true)
    expect(
      passingRefusal(
        'GitHub did not merge it: GitHub answered 405 merging o/r#3: Pull Request is not mergeable',
      ),
    ).toBe(false)
  })

  it('is a head that moved between the look and the merge', () => {
    expect(
      passingRefusal(
        'GitHub did not merge it: GitHub answered 409 merging o/r#3: Head branch was modified. Review and try the merge again.',
      ),
    ).toBe(true)
    expect(passingRefusal('GitHub did not merge it: Base branch was modified.')).toBe(true)
    expect(
      passingRefusal(
        'the pre-release branch moved to abc1234 after the release was asked for at def5678: ask for the release again to promote what is there now',
      ),
    ).toBe(true)
  })
})

describe('whether the release train holds a repository without looking further', () => {
  // Replay the facts that used to trigger the one-hour wait, including the boundary.
  it('allows a busy repository to release immediately and just before the hour', () => {
    const busy = { ...facts(), working: 1 }
    const almostAnHour = { ...busy, waitedMinutes: 59 }

    expect(trainHolds(busy)).toBe(false)
    expect(trainHolds(almostAnHour)).toBe(false)
    expect(recogniseRelease(busy)).toMatchObject({ kind: 'release_ready', head: HEAD })
    expect(attemptDue(almostAnHour)).toBe('release_ready')
  })

  it('still allows a busy repository to release at the hour unless a release is in flight', () => {
    const busy = { ...facts(), working: 3, waitedMinutes: 60 }
    const waiting = { ...busy, inFlight: 'a release waits for its checks' }

    expect(trainHolds(busy)).toBe(false)
    expect(attemptDue(busy)).toBe('release_ready')
    expect(trainHolds(waiting)).toBe(true)
    expect(recogniseRelease(waiting)).toBeUndefined()
  })

  it('holds a repository whose last release is still in flight or still watched', () => {
    expect(trainHolds(facts({ inFlight: 'a release waits for its checks' }))).toBe(true)
    expect(trainHolds(facts({ branch: { state: 'watching', detail: '' } }))).toBe(true)
  })

  it('holds a repository whose publication still waits and is not stalled, or could not be read', () => {
    expect(trainHolds(facts({ publication: waitingPublication(readOf(undefined)) }))).toBe(true)
    expect(
      trainHolds(
        facts({ publication: waitingPublication(unread('Version Packages', 'GitHub said 502')) }),
      ),
    ).toBe(true)
  })

  it('does not hold a repository whose publication waits on a Version Packages pull request with a failed check', () => {
    const stalled = readOf('checks failed on Version Packages #583: dep-check / suite')

    expect(trainHolds(facts({ publication: waitingPublication(stalled) }))).toBe(false)
  })
})

describe('recognising that a repository is ready for a release', () => {
  it('recognises integrated work on the head of the pre-release branch, on its oldest task', () => {
    expect(recogniseRelease(facts())).toEqual({
      kind: 'release_ready',
      taskId: 4,
      head: HEAD,
      evidence: '2 integrated issues wait for a release of paulo/app at dev1234: #40, #60',
      released: [
        { issue: 40, labels: ['factory'] },
        { issue: 60, labels: ['factory', 'bug'] },
      ],
    })
  })

  it('counts a resolved task the head holds, and anchors the release on it when nothing was integrated', () => {
    const resolved = { taskId: 9, issueNumber: 90, resolvedSha: 'r9' }
    const only = facts({
      releasable: [],
      resolvedCandidates: [resolved],
      resolved: readOf([resolved]),
      labels: readOf([{ issue: 90, labels: ['factory'] }]),
    })
    expect(trainHolds(only)).toBe(false)
    expect(recogniseRelease(only)).toMatchObject({
      kind: 'release_ready',
      taskId: 9,
      evidence: '1 issues wait for a release of paulo/app at dev1234: #90',
    })
    // The integrated task still anchors a release that carries both.
    expect(
      recogniseRelease({ ...only, releasable: [{ taskId: 4, issueNumber: 40 }] }),
    ).toMatchObject({ taskId: 4 })
  })

  it('releases nothing for a resolved task the head does not hold', () => {
    const resolved = { taskId: 9, issueNumber: 90, resolvedSha: 'r9' }
    const none = facts({
      releasable: [],
      resolvedCandidates: [resolved],
      resolved: readOf([]),
    })
    expect(trainHolds(none)).toBe(false)
    expect(recogniseRelease(none)).toBeUndefined()
  })

  it('gives an unknown exception when the commits of the resolved tasks could not be compared', () => {
    const resolved = { taskId: 9, issueNumber: 90, resolvedSha: 'r9' }
    const exception = recogniseRelease(
      facts({
        releasable: [],
        resolvedCandidates: [resolved],
        resolved: unread('whether dev1234 holds the commits', 'boom'),
      }),
    )
    expect(exception).toMatchObject({ kind: 'unknown', taskId: 9, head: HEAD })
  })

  it('anchors the release on the oldest integrated task the head holds, and counts only those', () => {
    const held = facts({ integrated: readOf([{ taskId: 6, issueNumber: 60 }]) })
    expect(recogniseRelease(held)).toMatchObject({
      kind: 'release_ready',
      taskId: 6,
      evidence: '1 integrated issues wait for a release of paulo/app at dev1234: #60',
    })
  })

  it('releases nothing when the head holds none of the integrated work', () => {
    expect(recogniseRelease(facts({ integrated: readOf([]) }))).toBeUndefined()
  })

  it('gives an unknown exception when the merges of the integrated tasks could not be compared', () => {
    const exception = recogniseRelease(
      facts({ integrated: unread('whether dev1234 holds the merges', 'boom') }),
    )
    expect(exception).toMatchObject({ kind: 'unknown', taskId: 4, head: HEAD })
  })

  it('recognises nothing in a repository the train holds', () => {
    expect(recogniseRelease(facts({ mode: 'manual' }))).toBeUndefined()
    expect(
      recogniseRelease(facts({ publication: waitingPublication(readOf(undefined)) })),
    ).toBeUndefined()
    expect(recogniseRelease(facts({ releasable: [] }))).toBeUndefined()
  })

  it('marks the exception of a repository in trial release mode as trial only', () => {
    expect(recogniseRelease(facts({ mode: 'trial' }))).toMatchObject({
      kind: 'release_ready',
      trialOnly: true,
    })
    expect(recogniseRelease(facts())).not.toHaveProperty('trialOnly')
  })

  it('releases nothing while the pre-release branch holds nothing the release branch lacks', () => {
    // The work is integrated but its promotion into develop has not merged: there is nothing to release yet.
    const unpromoted = facts({ ahead: 0 })
    expect(attemptDue(unpromoted)).toBeUndefined()
    expect(recogniseRelease(unpromoted)).toBeUndefined()
  })

  it('recognises a red release branch as blocking the train, with what watch-main saw', () => {
    const red = facts({ branch: { state: 'red', detail: 'the checks of abc1234 failed: CI' } })
    expect(recogniseRelease(red)).toEqual({
      kind: 'release_blocked',
      taskId: 4,
      head: HEAD,
      evidence: 'the checks of abc1234 failed: CI',
    })
  })

  it('gives an unknown exception when the head of the pre-release branch could not be read', () => {
    const notRead = facts({
      head: unread('the head of develop of paulo/app', 'GitHub answered 502'),
    })
    expect(recogniseRelease(notRead)).toEqual({
      kind: 'unknown',
      taskId: 4,
      head: 'none',
      evidence: 'could not read the head of develop of paulo/app: GitHub answered 502',
    })
  })

  const refused = (reason: string, kind: 'release_ready' | 'release_retry' = 'release_ready') => ({
    kind,
    outcome: 'refused' as const,
    reason,
  })
  const STILL_RUNNING = 'It was refused: the required check CI never reported on dev1234'

  it('retries once on the same head a release refused for a cause that ends by itself', () => {
    expect(recogniseRelease(facts({ attempts: [refused(STILL_RUNNING)] }))).toMatchObject({
      kind: 'release_retry',
      head: HEAD,
    })
  })

  it('retries once a release that was applied and then refused while it waited, for such a cause', () => {
    const applied = { kind: 'release_ready' as const, outcome: 'applied' as const, reason: 'r' }
    expect(
      recogniseRelease(facts({ attempts: [applied], waitRefusal: STILL_RUNNING })),
    ).toMatchObject({ kind: 'release_retry' })
    expect(recogniseRelease(facts({ attempts: [applied] }))).toBeUndefined()
  })

  it('does not retry a second time on the same head', () => {
    const attempts = [refused(STILL_RUNNING), refused(STILL_RUNNING, 'release_retry')]
    expect(recogniseRelease(facts({ attempts }))).toBeUndefined()
  })

  it('does not release again on a head it already released or escalated', () => {
    for (const outcome of ['applied', 'escalated'] as const) {
      const attempts = [{ kind: 'release_ready' as const, outcome, reason: 'r' }]
      expect(recogniseRelease(facts({ attempts }))).toBeUndefined()
    }
  })
})

describe('whether a release is due on the head that was read', () => {
  it('is none when the head was not read, or not read yet', () => {
    expect(attemptDue(facts({ head: unread('the head', 'timed out') }))).toBeUndefined()
    expect(attemptDue(facts({ head: undefined }))).toBeUndefined()
  })
})

describe('a fact the train never read', () => {
  it('is an unknown exception, not the absence of one', () => {
    expect(recogniseRelease(facts({ head: undefined }))).toMatchObject({
      kind: 'unknown',
      head: 'none',
      evidence: 'the head of the pre-release branch: never read',
    })
    expect(recogniseRelease(facts({ labels: undefined }))).toMatchObject({
      kind: 'unknown',
      head: HEAD,
      evidence: 'the labels of the issues: never read',
    })
  })
})

describe('the actor of a release the train starts', () => {
  it('is an agent, so it never counts as a decision of a person', () => {
    expect(COORDINATOR_ACTOR).toBe('agent:coordinator')
  })
})

describe('a red release branch that the release itself fixes', () => {
  const ok = { status: 'completed', conclusion: 'success' }
  const recovery = (over: Partial<RedRecovery> = {}): RedRecovery => ({
    failing: ['check', 'quality'],
    failingStatuses: 'none',
    developRuns: [
      { name: 'check', ...ok },
      { name: 'quality', ...ok },
    ],
    developStatuses: 'none',
    ...over,
  })
  const red = (r?: ReturnType<typeof readOf<RedRecovery>> | ReturnType<typeof unread>) =>
    facts({
      branch: { state: 'red', detail: 'failing: check, quality', sha: 'main123' },
      ...(r ? { recovery: r as RepositoryReleaseFacts['recovery'] } : {}),
    })

  it('releases when every failing check passes on develop', () => {
    const f = red(readOf(recovery()))
    expect(attemptDue(f)).toBe('release_ready')
    expect(recogniseRelease(f)?.kind).toBe('release_ready')
  })

  it('stays blocked when a check still fails, is pending, missing or reported twice with a failure', () => {
    const bad = [
      recovery({
        developRuns: [
          { name: 'check', ...ok },
          { name: 'quality', status: 'completed', conclusion: 'failure' },
        ],
      }),
      recovery({
        developRuns: [
          { name: 'check', ...ok },
          { name: 'quality', status: 'in_progress', conclusion: null },
        ],
      }),
      recovery({ developRuns: [{ name: 'check', ...ok }] }),
      recovery({
        developRuns: [
          { name: 'check', ...ok },
          { name: 'quality', ...ok },
          { name: 'quality', status: 'completed', conclusion: 'failure' },
        ],
      }),
      recovery({ developStatuses: 'failure' }),
      recovery({ developStatuses: 'pending' }),
      recovery({ failing: [] }),
      recovery({
        developRuns: [
          { name: 'check', ...ok },
          { name: 'quality', status: 'completed', conclusion: 'skipped' },
        ],
      }),
      recovery({
        developRuns: [
          { name: 'check', ...ok },
          { name: 'quality', status: 'completed', conclusion: 'neutral' },
        ],
      }),
      recovery({ failingStatuses: 'failure', developStatuses: 'none' }),
      recovery({ failingStatuses: 'error', developStatuses: 'pending' }),
    ]
    for (const r of bad) {
      expect(releaseFixesRed(r)).toBe(false)
      expect(recogniseRelease(red(readOf(r)))?.kind).toBe('release_blocked')
      expect(attemptDue(red(readOf(r)))).toBeUndefined()
    }
  })

  describe('whose failing check never ran on the head of develop (#1867)', () => {
    const unrun = (over: Partial<RedRecovery> = {}) =>
      recovery({ developRuns: [{ name: 'check', ...ok }], ...over })

    it('releases when the release branch requires that check, so the release pull request runs it on the head', () => {
      const f = red(readOf(unrun({ required: ['check', 'quality'] })))
      expect(awaitsRun(unrun({ required: ['check', 'quality'] }))).toBe(true)
      expect(attemptDue(f)).toBe('release_ready')
      const found = recogniseRelease(f)
      expect(found).toMatchObject({ kind: 'release_ready', verifiedHead: HEAD })
      expect(found?.evidence).toContain('quality never ran on dev1234')
      expect(found?.evidence).toContain('the release pull request runs them')
    })

    it('releases when no failing check ran on the head at all', () => {
      const f = red(readOf(recovery({ developRuns: [], required: ['check', 'quality'] })))
      expect(recogniseRelease(f)).toMatchObject({ kind: 'release_ready', verifiedHead: HEAD })
    })

    it('stays blocked, naming the check, when the release branch does not require it', () => {
      for (const required of [undefined, [], ['check']]) {
        const r = unrun(required ? { required } : {})
        expect(awaitsRun(r)).toBe(false)
        const found = recogniseRelease(red(readOf(r)))
        expect(found?.kind).toBe('release_blocked')
        expect(found?.evidence).toContain('quality never ran on dev1234')
        expect(found?.evidence).toContain('does not require them')
        expect(attemptDue(red(readOf(r)))).toBeUndefined()
      }
    })

    it('stays blocked when another failing check ran on the head and did not pass, even if required', () => {
      const required = ['check', 'quality']
      const bad = [
        recovery({
          developRuns: [{ name: 'check', status: 'completed', conclusion: 'failure' }],
          required,
        }),
        recovery({
          developRuns: [{ name: 'check', status: 'in_progress', conclusion: null }],
          required,
        }),
        unrun({ required, developStatuses: 'pending' }),
        unrun({ required, developStatuses: 'failure' }),
        recovery({ developRuns: [], required: [], failing: [] }),
      ]
      for (const r of bad) {
        expect(awaitsRun(r)).toBe(false)
        expect(recogniseRelease(red(readOf(r)))?.kind).toBe('release_blocked')
      }
    })

    it('stays blocked when the required check ran on the head and failed', () => {
      const r = recovery({
        developRuns: [
          { name: 'check', ...ok },
          { name: 'quality', status: 'completed', conclusion: 'failure' },
        ],
        required: ['check', 'quality'],
      })
      expect(awaitsRun(r)).toBe(false)
      const found = recogniseRelease(red(readOf(r)))
      expect(found?.kind).toBe('release_blocked')
      expect(found?.evidence).toBe('failing: check, quality')
    })

    it('counts a failed commit status the same way, by its required context, and never an unnamed one', () => {
      const status = {
        failing: [],
        failingStatuses: 'failure' as const,
        developRuns: [],
        developStatuses: 'none' as const,
        failingContexts: ['deploy'],
        developContexts: [],
      }
      expect(awaitsRun({ ...status, required: ['deploy'] })).toBe(true)
      expect(recogniseRelease(red(readOf({ ...status, required: ['deploy'] })))?.kind).toBe(
        'release_ready',
      )
      expect(awaitsRun({ ...status, required: [] })).toBe(false)
      expect(awaitsRun({ ...status, failingContexts: [], required: ['deploy'] })).toBe(false)
    })

    it('keeps the once-per-head rule after the release was tried on that head', () => {
      const f = {
        ...red(readOf(unrun({ required: ['check', 'quality'] }))),
        attempts: [{ kind: 'release_ready' as const, outcome: 'applied' as const, reason: 'x' }],
        waitRefusal: 'the required check quality failed on the release pull request',
      }
      expect(attemptDue(f)).toBeUndefined()
      expect(recogniseRelease(f)).toBeUndefined()
    })
  })

  it('stays blocked when a status failed on the red commit, even if develop is green', () => {
    for (const failingStatuses of ['failure', 'error'] as const) {
      expect(releaseFixesRed(recovery({ failingStatuses, developStatuses: 'success' }))).toBe(false)
    }
  })

  it('matches a failed commit status by context to a green one on develop', () => {
    const base = { failingStatuses: 'failure' as const, developStatuses: 'success' as const }
    const ctx = { failingContexts: ['deploy'] }
    expect(
      releaseFixesRed(
        recovery({ ...base, ...ctx, developContexts: [{ context: 'deploy', state: 'success' }] }),
      ),
    ).toBe(true)
    expect(releaseFixesRed(recovery({ ...base, ...ctx, developContexts: [] }))).toBe(false)
    expect(
      releaseFixesRed(
        recovery({ ...base, ...ctx, developContexts: [{ context: 'deploy', state: 'pending' }] }),
      ),
    ).toBe(false)
  })

  it('carries the develop head its checks were read at into the release exception', () => {
    expect(recogniseRelease(red(readOf(recovery())))).toMatchObject({ verifiedHead: HEAD })
    expect(recogniseRelease(facts())).not.toHaveProperty('verifiedHead')
  })

  it('is unknown when the checks could not be read', () => {
    const f = red(unread('the checks', 'GitHub answered 502'))
    expect(recogniseRelease(f)?.kind).toBe('unknown')
  })

  it('keeps the once-per-head rule after a fixed red branch', () => {
    const f = {
      ...red(readOf(recovery())),
      attempts: [{ kind: 'release_ready' as const, outcome: 'applied' as const, reason: 'x' }],
    }
    expect(attemptDue(f)).toBeUndefined()
  })

  it('reads the checks only for a red branch with a watched commit and commits to release', () => {
    expect(needsRecovery(red())).toBe(true)
    expect(needsRecovery(facts({ branch: { state: 'red', detail: '' } }))).toBe(false)
    expect(needsRecovery({ ...red(), ahead: 0 })).toBe(false)
    expect(needsRecovery(facts())).toBe(false)
  })

  it('names the checks that finished red, once each', () => {
    expect(
      failingNames([
        { name: 'a', status: 'completed', conclusion: 'failure' },
        { name: 'a', status: 'completed', conclusion: 'timed_out' },
        { name: 'b', status: 'completed', conclusion: 'success' },
        { name: 'c', status: 'in_progress', conclusion: null },
      ]),
    ).toEqual(['a'])
  })
})

describe('a publication that keeps the release train waiting', () => {
  const STARTED = '2026-11-19T02:07:00Z'
  const publication = {
    id: 52,
    taskId: 6,
    startedAt: STARTED,
    detail: 'waits for the Version Packages pull request',
    stalled: readOf<string | undefined>(undefined),
  }
  const at = (ms: number) => new Date(Date.parse(STARTED) + ms)
  const stalled = (over: Partial<RepositoryReleaseFacts> = {}) => facts({ publication, ...over })

  it('holds the train silently while it is younger than the limit', () => {
    expect(trainHolds(stalled())).toBe(true)
    expect(recognisePublicationStall(stalled({ at: at(PUBLICATION_STALL_MS - 60_000) }))).toBe(
      undefined,
    )
  })

  it('is an exception once it has waited the limit, on the task that started it, once per publication', () => {
    expect(recognisePublicationStall(stalled({ at: at(5 * 60 * 60_000) }))).toEqual({
      kind: 'publication_stalled',
      taskId: 6,
      head: 'publication:52',
      evidence:
        'publication 52 of paulo/app has waited 5 hours since 2026-11-19T02:07:00Z, and the release train waits for it: waits for the Version Packages pull request',
    })
  })

  it('says how long in hours, and when nothing said what it waits for', () => {
    const limit = stalled({
      at: at(PUBLICATION_STALL_MS),
      publication: { ...publication, detail: null },
    })
    expect(PUBLICATION_STALL_MS).toBe(3 * 60 * 60_000)
    expect(recognisePublicationStall(limit)?.evidence).toBe(
      'publication 52 of paulo/app has waited 3 hours since 2026-11-19T02:07:00Z, and the release train waits for it: it recorded nothing it waits for',
    )
  })

  it('says what failed on its Version Packages pull request, and that only a new promotion ends it', () => {
    const failed = stalled({
      at: at(4 * 60 * 60_000),
      publication: {
        ...publication,
        stalled: readOf<string | undefined>('checks failed on Version Packages #583: dep-check'),
      },
    })
    expect(trainHolds(failed)).toBe(false)
    expect(recognisePublicationStall(failed)?.evidence).toBe(
      'publication 52 of paulo/app has waited 4 hours since 2026-11-19T02:07:00Z, and only a new promotion ends it: waits for the Version Packages pull request; checks failed on Version Packages #583: dep-check',
    )
  })

  it('is none with no publication waiting, or no time to measure it against', () => {
    expect(recognisePublicationStall(facts({ at: at(10 * PUBLICATION_STALL_MS) }))).toBe(undefined)
    expect(recognisePublicationStall(stalled())).toBe(undefined)
  })
})
