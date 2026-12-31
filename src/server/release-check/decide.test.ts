import { describe, expect, it } from 'vitest'

import {
  FINDING_STATES,
  MAX_ISSUES_PER_ROUND,
  QUOTA_RETRY_MS,
  ROUND_LIMIT_MS,
  decideFilings,
  environmentSignature,
  incompleteReason,
  decideRound,
  decideVerifications,
  filedLabels,
  findingSignature,
  nextFindingState,
  pageSurface,
  quotaPauseUntil,
  roundExpired,
  roundState,
  startedIssues,
  type FiledBefore,
  type ReproducedFinding,
  type RoundFacts,
} from './decide'

const at = (minute: number) => new Date(Date.UTC(2026, 10, 29, 12, minute))
const release = (tag: string, minute: number) => ({ tag, sha: `sha-${tag}`, at: at(minute) })

const facts = (over: Partial<RoundFacts> = {}): RoundFacts => ({
  mode: 'trial',
  stagingUrl: 'https://staging.example',
  releases: [release('v1.2.0', 10)],
  tested: [],
  blocked: [],
  pause: null,
  quotaPause: null,
  now: at(10),
  running: false,
  ...over,
})

describe('a round with a journey nobody saw end', () => {
  it('names only unknown journeys and uses the first available cause', () => {
    const unknown = { journey: 'one', state: 'unknown' as const, observed: ' ' }
    expect(
      incompleteReason([
        unknown,
        { journey: 'two', state: 'passed', observed: 'ok' },
        { ...unknown, journey: 'three', observed: 'timed out' },
        { ...unknown, journey: 'four', observed: 'later' },
      ]),
    ).toBe('Unknown journeys: one, three, four. timed out')
    expect(incompleteReason([unknown])).toContain('No observation was recorded.')
  })

  it('is incomplete when nothing else was found', () => {
    expect(roundState({ journeys: ['passed', 'unknown'], findings: [], explored: true })).toBe(
      'incomplete',
    )
  })

  it('is found when another journey failed', () => {
    expect(roundState({ journeys: ['failed', 'unknown'], findings: [], explored: true })).toBe(
      'found',
    )
  })
})

describe('whether a release check round starts', () => {
  it('waits to retry a blocked tag only while the pause holds', () => {
    const pause = {
      reason: 'credit exhausted',
      since: at(5).toISOString(),
      until: at(15).toISOString(),
    }
    const blocked = ['v1.2.0']
    expect(decideRound(facts({ pause, blocked }))).toEqual({
      action: 'none',
      reason: 'provider_paused',
    })
    expect(decideRound(facts({ pause, blocked, now: at(15) }))).toMatchObject({ action: 'start' })
    expect(decideRound(facts({ blocked, tested: blocked }))).toEqual({
      action: 'none',
      reason: 'tested',
    })
  })

  it('waits for the agent quota before opening the blocked tag again (#1558)', () => {
    const quotaPause = {
      reason: "You've hit your weekly limit",
      since: at(5).toISOString(),
      until: at(40).toISOString(),
    }
    const blocked = ['v1.2.0']
    expect(decideRound(facts({ quotaPause, blocked }))).toEqual({
      action: 'none',
      reason: 'quota_paused',
    })
    // A newer release would only stop on the same quota: it waits too.
    expect(decideRound(facts({ quotaPause }))).toEqual({ action: 'none', reason: 'quota_paused' })
    expect(decideRound(facts({ quotaPause, blocked, now: at(40) }))).toEqual({
      action: 'start',
      release: release('v1.2.0', 10),
      skipped: [],
    })
  })

  it('waits for the reset the quota gave, or an hour when it gave none in the future', () => {
    expect(quotaPauseUntil(at(50).toISOString(), at(10))).toEqual(at(50))
    expect(quotaPauseUntil(undefined, at(10))).toEqual(new Date(at(10).getTime() + QUOTA_RETRY_MS))
    expect(quotaPauseUntil(at(5).toISOString(), at(10))).toEqual(
      new Date(at(10).getTime() + QUOTA_RETRY_MS),
    )
    expect(quotaPauseUntil('not a date', at(10))).toEqual(
      new Date(at(10).getTime() + QUOTA_RETRY_MS),
    )
  })

  it('files no environment issue for a quota stop', () => {
    expect(environmentSignature('auto', 'quota')).toBeUndefined()
    expect(environmentSignature('auto', 'canary')).toBe('release-check:environment:canary')
  })

  it('starts a round for the newest release that has none', () => {
    expect(decideRound(facts())).toEqual({
      action: 'start',
      release: release('v1.2.0', 10),
      skipped: [],
    })
  })

  it.each([
    ['off', { mode: 'off' as const }, 'off'],
    ['no staging is configured', { stagingUrl: undefined }, 'no_staging'],
    ['the staging address is empty', { stagingUrl: '' }, 'no_staging'],
    ['nothing was released', { releases: [] }, 'no_release'],
    ['the newest release was tested', { tested: ['v1.2.0'] }, 'tested'],
    ['a round still runs', { running: true }, 'round_running'],
  ])('starts none when %s', (_name, over, reason) => {
    expect(decideRound(facts(over))).toEqual({ action: 'none', reason })
  })

  it('tests only the newest release and names the untested ones before it, back to the last tested', () => {
    const decision = decideRound(
      facts({
        releases: [
          release('v1.0.0', 1),
          release('v1.3.0', 30),
          release('v1.1.0', 5),
          release('v1.2.0', 10),
        ],
        tested: ['v1.1.0'],
      }),
    )
    expect(decision).toEqual({
      action: 'start',
      release: release('v1.3.0', 30),
      skipped: ['v1.2.0'],
    })
  })

  it('says a running round before it would start, and a tested release before a running round', () => {
    expect(decideRound(facts({ running: true, tested: ['v1.2.0'] }))).toEqual({
      action: 'none',
      reason: 'tested',
    })
  })
})

describe('where a round is', () => {
  it.each([
    ['a journey has not started', { journeys: ['passed', 'planned'] as const }],
    ['a journey runs', { journeys: ['running'] as const }],
    ['the exploration has not ended', { explored: false }],
    ['a finding waits for its second pass', { findings: ['found'] as const }],
    ['a reproduced finding waits for its issue', { findings: ['reproduced'] as const }],
  ])('runs while %s', (_name, over) => {
    expect(roundState({ journeys: ['passed'], findings: [], explored: true, ...over })).toBe(
      'running',
    )
  })

  it('passed when every journey passed and nothing found was real', () => {
    expect(
      roundState({ journeys: ['passed', 'passed'], findings: ['not_reproduced'], explored: true }),
    ).toBe('passed')
  })

  it.each([
    ['a journey failed', { journeys: ['passed', 'failed'] as const }],
    ['an issue was filed', { findings: ['filed'] as const }],
    ['a finding was held at the limit', { findings: ['held'] as const }],
    ['a finding was a duplicate', { findings: ['duplicate'] as const }],
  ])('found something when %s', (_name, over) => {
    expect(roundState({ journeys: ['passed'], findings: [], explored: true, ...over })).toBe(
      'found',
    )
  })
})

describe('what a finding moves to', () => {
  it.each([
    ['found', 'reproduced', 'reproduced'],
    ['found', 'not_reproduced', 'not_reproduced'],
    ['reproduced', 'filed', 'filed'],
    ['reproduced', 'duplicate', 'duplicate'],
    ['reproduced', 'held', 'held'],
    ['held', 'filed', 'filed'],
    ['filed', 'gone', 'verified'],
    ['filed', 'still_there', 'reopened'],
    ['verified', 'still_there', 'reopened'],
    ['reopened', 'gone', 'verified'],
    ['reopened', 'still_there', 'reopened'],
  ] as const)('%s on %s is %s', (state, event, next) => {
    expect(nextFindingState(state, event)).toBe(next)
  })

  it('files nothing that was not reproduced', () => {
    expect(nextFindingState('found', 'filed')).toBeUndefined()
    expect(nextFindingState('not_reproduced', 'filed')).toBeUndefined()
  })

  it('has a row for every state', () => {
    for (const state of FINDING_STATES) {
      expect(() => nextFindingState(state, 'gone')).not.toThrow()
    }
  })
})

describe('which reproduced findings become issues', () => {
  const finding = (id: number, over: Partial<ReproducedFinding> = {}): ReproducedFinding => ({
    id,
    severity: 'medium',
    signature: `release-check:page_error:/problem-${id}`,
    ...over,
  })

  it('files nothing in trial and holds every finding for the owner', () => {
    expect(decideFilings('trial', [finding(1), finding(2)], 0)).toEqual([
      { id: 1, action: 'hold' },
      { id: 2, action: 'hold' },
    ])
  })

  it('files the worst first and holds what is past the limit', () => {
    const reproduced = [
      ...Array.from({ length: MAX_ISSUES_PER_ROUND }, (_, i) => finding(i + 1)),
      finding(50, { severity: 'blocker' }),
    ]
    const filings = decideFilings('auto', reproduced, 0)
    expect(filings[0]).toEqual({
      id: 50,
      action: 'file',
      labels: ['release-check', 'bug', 'factory'],
    })
    expect(filings.filter((f) => f.action === 'file')).toHaveLength(MAX_ISSUES_PER_ROUND)
    expect(filings.at(-1)).toEqual({ id: MAX_ISSUES_PER_ROUND, action: 'hold' })
  })

  it('counts the issues the round already filed against the limit', () => {
    const filings = decideFilings('auto', [finding(1), finding(2)], MAX_ISSUES_PER_ROUND - 1)
    expect(filings).toEqual([
      { id: 1, action: 'file', labels: ['release-check', 'bug', 'factory'] },
      { id: 2, action: 'hold' },
    ])
  })

  it('holds everything when the round already filed more than the limit', () => {
    expect(decideFilings('auto', [finding(1)], MAX_ISSUES_PER_ROUND + 3)).toEqual([
      { id: 1, action: 'hold' },
    ])
  })

  it('names an open issue that already says it, in any mode, and spends no room on it', () => {
    const reproduced = [finding(1, { openIssue: 77, severity: 'blocker' }), finding(2)]
    expect(decideFilings('auto', reproduced, MAX_ISSUES_PER_ROUND - 1)).toEqual([
      { id: 1, action: 'duplicate', issueNumber: 77 },
      { id: 2, action: 'file', labels: ['release-check', 'bug', 'factory'] },
    ])
    expect(decideFilings('trial', reproduced, 0)[0]).toEqual({
      id: 1,
      action: 'duplicate',
      issueNumber: 77,
    })
  })

  it('files one issue for two findings with one signature', () => {
    const same = { signature: 'release-check:task_never_starts:/tasks/[id]' }
    expect(
      decideFilings(
        'auto',
        [finding(1, same), finding(2, { ...same, severity: 'high' }), finding(3)],
        MAX_ISSUES_PER_ROUND - 2,
      ),
    ).toEqual([
      { id: 2, action: 'file', labels: ['release-check', 'bug', 'factory'] },
      { id: 3, action: 'file', labels: ['release-check', 'bug', 'factory'] },
    ])
  })

  it('orders two findings of one severity by when they were found', () => {
    expect(decideFilings('auto', [finding(9), finding(3)], 0).map((f) => f.id)).toEqual([3, 9])
  })

  it('hands an issue to the factory only in auto', () => {
    expect(filedLabels('trial')).toEqual(['release-check', 'bug'])
    expect(filedLabels('auto')).toContain('factory')
  })
})

describe('the signature a finding is filed by', () => {
  it('groups a journey across surfaces and distinguishes symptoms', () => {
    const signature = findingSignature('send-work-back', 'other', '/cockpit')
    expect(signature).toBe('release-check:send-work-back:other')
    expect(findingSignature('send-work-back', 'other', '/tasks/[id]')).toBe(signature)
    expect(findingSignature('send-work-back', 'page_error', '/cockpit')).not.toBe(signature)
    expect(findingSignature('release', 'other', '/cockpit')).not.toBe(signature)
  })

  it('in exploration groups task IDs under one route and distinguishes different symptoms and routes', () => {
    const surface = pageSurface('https://staging.example/tasks/42/?view=log#here')!
    expect(surface).toBe(pageSurface('/tasks/77'))
    const signature = findingSignature('explorer', 'task_never_starts', surface)
    expect(signature).toBe('release-check:task_never_starts:/tasks/[id]')
    expect(findingSignature('explorer', 'page_error', surface)).not.toBe(signature)
    expect(findingSignature('explorer', 'task_never_starts', '/')).not.toBe(signature)
  })

  it('distinguishes long routes even when the first 80 characters match', () => {
    const path = '/' + 'a'.repeat(80)
    expect(findingSignature('explorer', 'page_error', path + '/first')).not.toBe(
      findingSignature('explorer', 'page_error', path + '/second'),
    )
  })

  it('keeps the board route, normalizes repository pages and rejects malformed URLs', () => {
    expect(pageSurface('/')).toBe('/')
    expect(pageSurface('/repositories/acme/service')).toBe('/repositories/[owner]/[name]')
    expect(pageSurface('https://')).toBeUndefined()
  })
})

describe('what a round says of the findings filed before it', () => {
  const SIGNATURE = 'release-check:wrong_state_shown:/repositories'
  const before = (over: Partial<FiledBefore> = {}): FiledBefore => ({
    id: 4,
    signature: SIGNATURE,
    source: 'release',
    state: 'filed',
    issueClosed: true,
    ...over,
  })
  const clean = { reproduced: [], contained: new Set([4]), passed: new Set([4]) }

  it('verifies one whose issue is closed when the release contains its fix and its own replay passed', () => {
    expect(decideVerifications([before()], clean)).toEqual([{ id: 4, event: 'gone' }])
  })

  it('verifies a reopened one the same way', () => {
    expect(decideVerifications([before({ state: 'reopened' })], clean)).toEqual([
      { id: 4, event: 'gone' },
    ])
  })

  it.each([
    ['its issue is still open', before({ issueClosed: false }), clean],
    ['the tag lacks its merge', before(), { ...clean, contained: new Set<number>() }],
    ['only another finding passed', before(), { ...clean, passed: new Set([5]) }],
    ['the replay did not finish', before(), { ...clean, passed: new Set<number>() }],
    ['it is already verified', before({ state: 'verified' }), clean],
  ])('leaves one alone when %s', (_name, finding, round) => {
    expect(decideVerifications([finding], round)).toEqual([])
  })

  it('gives a reproduction precedence over a passing replay of the same finding', () => {
    const round = { ...clean, reproduced: [SIGNATURE] }
    expect(decideVerifications([before()], round)).toEqual([{ id: 4, event: 'still_there' }])
  })

  it('says nothing twice of one that is already reopened and still there', () => {
    const round = { ...clean, reproduced: [SIGNATURE] }
    expect(decideVerifications([before({ state: 'reopened', issueClosed: false })], round)).toEqual(
      [],
    )
  })

  it.each(['filed', 'verified', 'reopened'] as const)(
    'ignores a reproduced %s finding when the release lacks its fix',
    (state) => {
      const round = { ...clean, reproduced: [SIGNATURE], contained: new Set([5]) }
      expect(decideVerifications([before({ state })], round)).toEqual([])
    },
  )

  it.each(['filed', 'verified', 'reopened'] as const)(
    'reopens a reproduced %s finding only when its issue is closed and the fix is contained',
    (state) => {
      const round = { ...clean, reproduced: [SIGNATURE], passed: new Set<number>() }
      expect(decideVerifications([before({ state, issueClosed: false })], round)).toEqual([])
      expect(decideVerifications([before({ state })], round)).toEqual([
        { id: 4, event: 'still_there' },
      ])
    },
  )
})

describe('a round past its limit', () => {
  const started = new Date(Date.UTC(2026, 10, 29, 12))

  it('is not expired at the limit, and is right after it', () => {
    expect(roundExpired(started, new Date(started.getTime() + ROUND_LIMIT_MS))).toBe(false)
    expect(roundExpired(started, new Date(started.getTime() + ROUND_LIMIT_MS + 1))).toBe(true)
  })
})

it('files only in auto mode with one environment signature per step', () => {
  expect(environmentSignature('auto', 'canary')).toBe('release-check:environment:canary')
  expect(environmentSignature('auto', 'setup')).toBe('release-check:environment:setup')
  expect(environmentSignature('trial', 'canary')).toBeUndefined()
  expect(environmentSignature('off', 'canary')).toBeUndefined()
})

describe('the issues a round started', () => {
  const open = (number: number, minute: number, labels = ['factory']) => ({
    number,
    labels,
    state: 'open' as const,
    createdAt: at(minute),
  })

  it('are the open factory issues opened from the round’s start to its cleanup, bounds included', () => {
    expect(startedIssues([open(1, 10), open(2, 30), open(3, 50)], at(10), at(50))).toEqual([
      1, 2, 3,
    ])
  })

  it('leave out what was opened outside the round, closed, unlabelled, or filed by release check', () => {
    const issues = [
      open(1, 9),
      open(2, 51),
      { ...open(3, 20), state: 'closed' as const },
      { ...open(4, 20), state: undefined },
      open(5, 20, ['bug']),
      open(6, 20, ['release-check', 'bug', 'factory']),
      open(7, 20, ['bug', 'factory']),
    ]
    expect(startedIssues(issues, at(10), at(50))).toEqual([7])
  })
})
