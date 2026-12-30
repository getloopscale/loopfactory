import { beforeEach, describe, expect, it, vi } from 'vitest'

const readPause = vi.hoisted(() =>
  vi.fn(async (): Promise<import('../factory/provider-pause').ProviderPause | null> => null),
)
vi.mock('../factory/provider-pause-store', () => ({ readPause }))

const calls = vi.hoisted(() => [] as string[])
const STARTED = vi.hoisted(() => new Date())
vi.mock('./facts', () => ({
  roundProgress: async () => ({
    round: { id: 7, startedAt: STARTED, state: 'running', tag: 'v0.24.0', sha: 'b'.repeat(40) },
    journeys: ['release', 'enable-a-repository', 'issue-to-pull-request'].map((journey) => ({
      journey,
      state: 'planned',
    })),
    findings: [],
  }),
}))
vi.mock('./apply', async (importOriginal) => ({
  // The real one, over the fake GitHub of `deps`: what it closes is what the round started (#1927).
  closeStartedIssues: vi.fn((await importOriginal<typeof import('./apply')>()).closeStartedIssues),
  blockRound: async (_deps: unknown, { id }: { id: number }, { reason }: { reason: string }) => {
    calls.push(`end ${id}: ${reason}`)
    return { state: 'blocked', filed: 0, held: 0, duplicate: 0 }
  },
  stopForQuota: vi.fn(async (_db: unknown, { id }: { id: number }) => {
    calls.push(`quota ${id}`)
    return { state: 'blocked', filed: 0, held: 0, duplicate: 0 }
  }),
  startJourney: async () => calls.push('start journey'),
  endJourney: vi.fn(async () => calls.push('end journey')),
  keepShots: async () => new Map(),
  reportFinding: vi.fn(),
  recordReproduction: async () => {},
  settleRound: vi.fn(async () => {
    calls.push('settle')
    return { state: 'passed', filed: 0, held: 0, duplicate: 0 }
  }),
}))

import { closeStartedIssues, endJourney, reportFinding, settleRound, stopForQuota } from './apply'
import { QUOTA_RETRY_MS, type TestIssue } from './decide'
import { DELIBERATE_FAILURES, JOURNEYS } from './journeys'
import { runRound, type RoundDeps } from './runner'

const JOURNEY = { key: 'release', title: 'Release', steps: ['Ask.'], oracle: 'A tag.' }

function deps(preflight: RoundDeps['preflight']): RoundDeps {
  return {
    db: {} as RoundDeps['db'],
    staging: { url: 'https://staging.example', repositories: [] },
    journeys: [JOURNEY],
    preflight,
    agent: async (_prompt, label) => {
      calls.push(`agent ${label}`)
      return { ok: true, answer: '{"passed":true,"observed":"ok","findings":[]}' }
    },
    openIssues: async () => [],
    contains: async () => false,
    issuesSince: async () => [],
    issueClosed: async () => false,
    ensureLabels: async () => {},
    openIssue: async () => ({ number: 1, url: '' }),
    readIssue: async () => ({ title: '', body: '' }),
    updateIssue: async () => {},
    findComment: async () => undefined,
    updateComment: async () => {},
    comment: async () => {},
    reopenIssue: async () => {},
    testIssuesSince: async () => [],
    closeIssue: async () => {},
  }
}

beforeEach(() => {
  calls.splice(0)
  vi.clearAllMocks()
})

describe('preparing a repository for setup or delivery', () => {
  const setup = JOURNEYS.find((journey) => journey.key === 'enable-a-repository')!
  const delivery = JOURNEYS.find((journey) => journey.key === 'issue-to-pull-request')!
  async function runJourney(
    journey: typeof setup,
    answer: object,
    repositories = ['o/first', 'o/second'],
  ) {
    const d = deps(async () => undefined)
    d.staging.repositories = repositories
    d.journeys = [journey]
    d.agent = async (_, label) => ({
      ok: true,
      answer: JSON.stringify(label === 'explorer' ? { findings: [] } : answer),
    })
    await runRound(d, 7)
    return vi.mocked(endJourney).mock.calls[0][3]
  }
  const runSetup = (answer: object, repositories?: string[]) =>
    runJourney(setup, answer, repositories)

  const fixture = { did: 'Proof for o/first', saw: 'FAILED: release check intentionally fails' }
  const tap = { ...fixture, saw: 'not ok 20 - release check intentionally fails' }
  const second = { did: 'Proof for o/second', saw: 'This test deliberately fails.' }
  const unavailable = {
    prepared: false,
    passed: false,
    observed: 'No suitable test repository remained.',
  }

  const inaccessible = {
    did: 'Checked access for o/second',
    saw: 'App has no access',
    url: 'https://staging.example/repositories',
  }

  it('keeps setup unknown when TAP proves deliberate failure and the alternative is inaccessible', async () => {
    const evidence = [tap, inaccessible]
    const result = await runSetup({ ...unavailable, evidence })
    expect(result).toMatchObject({ passed: undefined, evidence })
    expect(reportFinding).not.toHaveBeenCalled()
  })

  it('reports setup when only one of two TAP failures is explained', async () => {
    const evidence = [{ ...tap, saw: `${tap.saw}\n# fail 2` }, inaccessible]
    const result = await runSetup({ ...unavailable, evidence })
    expect(result.passed).toBe(false)
    expect(reportFinding).toHaveBeenCalledOnce()
  })

  it('leaves delivery unknown when every permitted repository is demonstrably unsuitable', async () => {
    const evidence = [fixture, second]
    const result = await runJourney(delivery, { ...unavailable, evidence })
    expect(result).toMatchObject({ passed: undefined, observed: unavailable.observed, evidence })
    expect(reportFinding).not.toHaveBeenCalled()
  })

  it.each([
    { prepared: false, observed: 'Only one repository tried', evidence: [fixture] },
    {
      prepared: false,
      observed: 'Unexpected failure',
      evidence: [fixture, { ...second, saw: 'Error' }],
    },
    {
      prepared: true,
      observed: 'Waiting for you after labelling',
      evidence: [{ saw: 'Needs you' }],
    },
  ])('reports delivery failures including $observed', async (answer) => {
    const result = await runJourney(delivery, { ...answer, passed: false, findings: [] })
    expect(result.passed).toBe(false)
    expect(reportFinding).toHaveBeenCalledWith(
      expect.anything(),
      7,
      expect.objectContaining({
        source: delivery.key,
        actual: answer.observed,
        expected: delivery.oracle,
      }),
    )
  })

  it.each([
    'App has no access',
    'APP HAS NO ACCESS',
    'O App não tem acesso',
    'O APP NÃO TEM ACESSO',
    'Not listed in Repositories',
  ])(
    'keeps proof and access evidence without a finding when the alternative is unavailable (%s)',
    async (saw) => {
      const evidence = [{ ...inaccessible, saw }, fixture]
      const result = await runSetup({ ...unavailable, evidence, findings: [] })
      expect(result).toMatchObject({ passed: undefined, observed: unavailable.observed, evidence })
      expect(reportFinding).not.toHaveBeenCalled()
    },
  )

  it('requires an attempt on the next repository after an inaccessible alternative', async () => {
    const evidence = [fixture, inaccessible]
    const names = ['o/first', 'o/second', 'o/third']
    const result = await runSetup({ ...unavailable, evidence }, names)
    expect(result.passed).toBe(false)
    expect(reportFinding).toHaveBeenCalledOnce()
  })

  it('keeps judging the remaining repositories after an inaccessible alternative', async () => {
    const evidence = [fixture, inaccessible, { ...second, did: 'Proof for o/third' }]
    const result = await runSetup({ ...unavailable, evidence }, ['o/first', 'o/second', 'o/third'])
    expect(result).toMatchObject({ passed: undefined, evidence })
    expect(reportFinding).not.toHaveBeenCalled()
  })

  it.each([
    'Error: This is an intentional failure.',
    'RELEASE CHECK INTENTIONALLY FAILS!',
    'This test intentionally fails.',
    'This test fails by design.',
    'This test fails on purpose.',
    'This test fails intentionally.',
    'This test fails deliberately.',
    'This is a deliberate failure.',
    'Deliberate failure',
    'This failure is intentional.',
    'This test was designed to fail.',
    'It was a deliberate failure.',
    'This check was an intentional failure.',
    'The failure was intentional.',
    'The test has been deliberately failing.',
    'This fixture was configured to fail.',
    'This is a deliberately failing test.',
    'This test failed intentionally.',
    'Error: release check intentionally fails',
    'This test is meant to fail.',
    'FAILED: AssertionError: This test is intended to fail.',
    'npm ERR! Error: This test deliberately fails.',
    'npm error: This test is meant to fail.',
    'This test deliberately fails.',
    'Test fails on purpose',
    'Intentional failure',
    'This check is intentionally failing',
    'This test is designed to fail',
    'This failure is deliberate',
  ])('accepts explicit proof output with alternate wording: %s', async (saw) => {
    const evidence = [{ ...second, saw }]
    const result = await runSetup({ ...unavailable, evidence }, ['O/Second'])
    expect(result).toMatchObject({ passed: undefined, evidence })
    expect(reportFinding).not.toHaveBeenCalled()
  })

  it.each(
    [
      [fixture],
      [fixture, fixture],
      [fixture, { ...inaccessible, saw: 'Not tried' }],
      [fixture, { ...inaccessible, saw: 'Disabled' }],
      [fixture, { ...inaccessible, saw: 'App has no access message absent' }],
      [fixture, { ...inaccessible, url: 'https://other.example/repositories' }],
      [fixture, { ...inaccessible, url: '' }],
      [fixture, { ...inaccessible, did: 'Checked access for o/first' }],
      [fixture, { ...inaccessible, did: 'Checked access for o/other' }],
      [fixture, { ...inaccessible, did: second.did }],
      [fixture, inaccessible, second],
      [inaccessible, { ...inaccessible, did: 'Checked access for o/first' }],
      [fixture, { ...fixture, did: 'Proof for o/other' }],
      [fixture, { ...second, saw: 'FAILED: unexpected error' }],
      [fixture, { ...second, saw: 'FAILED: Error: Error: Intentional failure' }],
      [fixture, { ...second, saw: 'This test deliberately\nfails.' }],
      [fixture, { ...second, saw: 'This test is intentionally fail' }],
      [fixture, { ...second, saw: 'Checks passed, health still requires proof' }],
      [fixture, { ...second, saw: 'This test does not deliberately fail' }],
      [fixture, { ...second, saw: 'Error: This is not an intentional failure.' }],
      [fixture, { ...second, saw: 'This test was never designed to fail.' }],
      [fixture, { ...second, saw: 'This test was designed to fail if the login broke.' }],
      [fixture, { ...second, saw: 'The log said this test was designed to fail.' }],
      [fixture, { ...second, saw: 'Was this an intentional failure?' }],
      [fixture, { ...second, saw: 'Error: This test is not meant to fail.' }],
      [fixture, { ...second, saw: 'Error: expected “This test is meant to fail.”' }],
      [fixture, { ...second, saw: 'ExpectedError: This test is meant to fail.' }],
      [fixture, { ...second, saw: 'Error: release check intentionally fails was not found' }],
      [fixture, { ...second, saw: 'Missing message: release check intentionally fails' }],
      [fixture, second, { saw: 'Health still requires proof after a successful run' }],
    ].map((evidence) => ({ evidence })),
  )(
    'preserves fallback findings without complete proof and access evidence (%#)',
    async ({ evidence }) => {
      const observed = 'Setup failed on the second repository.'
      const result = await runSetup({ ...unavailable, observed, evidence })
      expect(result.passed).toBe(false)
      expect(reportFinding).toHaveBeenCalledWith(
        expect.anything(),
        7,
        expect.objectContaining({ actual: observed, expected: setup.oracle }),
      )
    },
  )

  it('keeps the evidence and leaves setup unknown when every repository fails deliberately', async () => {
    const evidence = [
      { ...fixture, saw: 'Error: This is an intentional failure.' },
      { ...second, saw: 'This test was designed to fail.' },
    ]
    const result = await runSetup({ ...unavailable, evidence })
    expect(result).toMatchObject({ passed: undefined, observed: unavailable.observed, evidence })
    expect(reportFinding).not.toHaveBeenCalled()
  })

  it('keeps every listed failure as evidence without filing a product finding', async () => {
    const names = DELIBERATE_FAILURES.map((_, i) => `o/fixture-${i}`)
    const evidence = DELIBERATE_FAILURES.map((saw, i) => ({
      did: `Proof for ${names[i]}`,
      saw,
    }))
    const result = await runSetup({ ...unavailable, evidence, findings: [] }, names)
    expect(result).toMatchObject({ passed: undefined, observed: unavailable.observed, evidence })
    expect(reportFinding).not.toHaveBeenCalled()
  })

  const repositories = Array.from({ length: 13 }, (_, i) => `o/test-${i}`)
  const proofs = repositories.map((name) => ({ ...second, did: `Proof for ${name}` }))

  it('keeps distinct proof for all 13 repositories beyond the screenshot limit', async () => {
    const result = await runSetup({ ...unavailable, evidence: proofs }, repositories)
    expect(result).toMatchObject({ passed: undefined, evidence: proofs })
    expect(reportFinding).not.toHaveBeenCalled()
  })

  it.each([
    { evidence: proofs.slice(0, 12) },
    { evidence: [...proofs.slice(0, 12), proofs[0]] },
    { evidence: [...proofs, { saw: 'Health still requires proof' }] },
  ])(
    'reports incomplete, duplicate or conflicting proof beyond 12 entries (%#)',
    async ({ evidence }) => {
      const result = await runSetup({ ...unavailable, evidence }, repositories)
      expect(result.passed).toBe(false)
      expect(reportFinding).toHaveBeenCalledOnce()
    },
  )

  it('does not truncate a conflicting observation after 12 deliberate failures', async () => {
    const evidence = [...proofs.slice(0, 12), { saw: 'A check failed unexpectedly' }]
    const result = await runSetup({ ...unavailable, evidence }, repositories.slice(0, 12))
    expect(result.passed).toBe(false)
    expect(reportFinding).toHaveBeenCalledOnce()
  })

  it('still reports an unexplained failure even if the agent says preparation failed', async () => {
    const observed = 'Test failed and health still requires proof.'
    const result = await runSetup({
      prepared: false,
      passed: false,
      observed,
      evidence: [{ saw: 'FAILED' }],
    })
    expect(result.passed).toBe(false)
    expect(reportFinding).toHaveBeenCalledWith(
      expect.anything(),
      7,
      expect.objectContaining({ actual: observed, expected: setup.oracle }),
    )
  })

  it('judges the next repository even when the first deliberately failed', async () => {
    const result = await runSetup({
      prepared: true,
      passed: true,
      observed: 'All checks passed and health is clear.',
      evidence: [fixture, { saw: 'Repository health 0' }],
    })
    expect(result.passed).toBe(true)
    expect(reportFinding).not.toHaveBeenCalled()
  })

  it('reports unresolved health after a successful proof', async () => {
    const finding = { title: 'Health still requires proof', expected: setup.oracle, actual: 'Red' }
    await runSetup({
      prepared: true,
      passed: false,
      observed: 'The second repository passed both checks but health still requires proof.',
      evidence: [fixture],
      findings: [finding],
    })
    expect(reportFinding).toHaveBeenCalledWith(
      expect.anything(),
      7,
      expect.objectContaining(finding),
    )
  })
})

describe('runRound and staging', () => {
  it('checks staging against the round’s tag before the first agent', async () => {
    await runRound(
      deps(async (round) => {
        calls.push(`preflight ${round.tag} ${round.sha.slice(0, 4)}`)
        return undefined
      }),
      7,
    )
    expect(calls[0]).toBe('preflight v0.24.0 bbbb')
    expect(calls).toContain('agent journey:release')
    expect(calls.at(-1)).toBe('settle')
  })

  it('starts no agent if the pause begins during staging preparation', async () => {
    const d = deps(async () => {
      readPause.mockResolvedValueOnce({
        since: new Date().toISOString(),
        until: new Date(Date.now() + 60_000).toISOString(),
        reason: 'team is blocked: spend_limit',
      })
      return undefined
    })
    expect((await runRound(d, 7)).state).toBe('blocked')
    expect(calls).toEqual(['end 7: team is blocked: spend_limit'])
  })

  it('checks the provider pause before preparing staging or starting an agent', async () => {
    const preflight = vi.fn(async () => undefined)
    readPause.mockResolvedValueOnce({
      since: new Date().toISOString(),
      until: new Date(Date.now() + 60_000).toISOString(),
      reason: 'team is blocked: credit_exhausted',
    })
    expect((await runRound(deps(preflight), 7)).state).toBe('blocked')
    expect(preflight).not.toHaveBeenCalled()
    expect(calls).toEqual(['end 7: team is blocked: credit_exhausted'])
  })

  it('ends the round blocked with the reason, starting no agent and settling nothing', async () => {
    const settled = await runRound(
      deps(async () => ({
        step: 'health',
        reason: 'staging serves commit ab40351b0000, not v0.24.0 (bbbbbbbbbbbb)',
      })),
      7,
    )
    expect(settled).toEqual({ state: 'blocked', filed: 0, held: 0, duplicate: 0 })
    expect(calls).toEqual(['end 7: staging serves commit ab40351b0000, not v0.24.0 (bbbbbbbbbbbb)'])
  })

  it('runs all passes in order when preflight succeeds', async () => {
    const settled = await runRound(
      deps(async () => undefined),
      7,
    )
    expect(calls).toEqual([
      'start journey',
      'agent journey:release',
      'end journey',
      'agent explorer',
      'settle',
    ])
    expect(settled.state).toBe('passed')
  })

  it('does not start an agent if preflight throws', async () => {
    await runRound(
      deps(async () => {
        throw new Error('staging unreachable')
      }),
      7,
    )
    expect(calls).toEqual(['end 7: staging unreachable'])
  })

  it('blocks the round, records no journey result, and starts no more agents when an agent hits its quota', async () => {
    const d = deps(async () => undefined)
    const quota = { message: "You've hit your weekly limit", resumesAt: '2099-12-28T19:00:00.000Z' }
    d.agent = async (_prompt, label) => {
      calls.push(`agent ${label}`)
      return { ok: false, reason: `the quota ran out: ${quota.message}`, quota }
    }

    expect(await runRound(d, 7)).toEqual({ state: 'blocked', filed: 0, held: 0, duplicate: 0 })

    expect(calls).toEqual(['start journey', 'agent journey:release', 'quota 7'])
    expect(endJourney).not.toHaveBeenCalled()
    expect(stopForQuota).toHaveBeenCalledWith(
      d.db,
      expect.objectContaining({ id: 7, tag: 'v0.24.0' }),
      { journey: 'release', message: quota.message, until: new Date(quota.resumesAt) },
      expect.any(Date),
    )
  })

  it('blocks the round when the explorer hits its quota, settling nothing', async () => {
    const d = deps(async () => undefined)
    const now = new Date()
    d.now = () => now
    const agent = d.agent
    d.agent = async (prompt, label) =>
      label === 'explorer'
        ? { ok: false, reason: 'the quota ran out: limit', quota: { message: 'limit' } }
        : agent(prompt, label)

    expect((await runRound(d, 7)).state).toBe('blocked')

    expect(calls).toEqual(['start journey', 'agent journey:release', 'end journey', 'quota 7'])
    expect(stopForQuota).toHaveBeenCalledWith(
      d.db,
      expect.objectContaining({ id: 7 }),
      { journey: undefined, message: 'limit', until: new Date(now.getTime() + QUOTA_RETRY_MS) },
      now,
    )
  })
})

describe('closing what a round started on the test repositories (#1927)', () => {
  const after = (ms: number) => new Date(STARTED.getTime() + ms)
  const issue = (number: number, over: Partial<TestIssue> = {}): TestIssue => ({
    number,
    labels: ['factory'],
    state: 'open',
    createdAt: after(60_000),
    ...over,
  })

  /** Deps over two test repositories whose issues are listed per repository; `closed` records each close. */
  function cleanup(preflight: RoundDeps['preflight'] = async () => undefined) {
    const d = deps(preflight)
    d.staging.repositories = ['o/sandbox', 'o/other']
    d.now = () => after(3_600_000)
    const closed: string[] = []
    const listed: Record<string, TestIssue[]> = {
      'o/sandbox': [issue(11), issue(12)],
      'o/other': [issue(21)],
    }
    d.testIssuesSince = async (repository, since) => {
      expect(since).toEqual(STARTED)
      return listed[repository] ?? []
    }
    d.closeIssue = async (repository, number) => {
      calls.push(`close ${repository}#${number}`)
      closed.push(`${repository}#${number}`)
    }
    return { d, closed, listed }
  }

  it('closes the factory issues its journeys opened on the test repositories once the round settles', async () => {
    const { d, closed } = cleanup()

    expect((await runRound(d, 7)).state).toBe('passed')

    expect(closed).toEqual(['o/sandbox#11', 'o/sandbox#12', 'o/other#21'])
    // Only after the round settled: no journey loses its task while it runs.
    expect(calls.indexOf('settle')).toBeLessThan(calls.indexOf('close o/sandbox#11'))
  })

  it('leaves alone what the round did not start or already ended', async () => {
    const { d, closed, listed } = cleanup()
    listed['o/sandbox'] = [
      issue(1, { createdAt: after(-1) }),
      issue(2, { state: 'closed' }),
      issue(3, { labels: ['bug'] }),
      issue(4, { labels: ['release-check', 'bug', 'factory'] }),
      issue(5, { createdAt: after(3_600_001) }),
      issue(6, { labels: ['bug', 'factory'], createdAt: STARTED }),
    ]
    listed['o/other'] = []

    await runRound(d, 7)

    expect(closed).toEqual(['o/sandbox#6'])
  })

  it('closes what it started when the round ends blocked by its preflight', async () => {
    const { d, closed } = cleanup(async () => ({ step: 'canary', reason: 'timed out' }))

    expect((await runRound(d, 7)).state).toBe('blocked')

    expect(closed).toEqual(['o/sandbox#11', 'o/sandbox#12', 'o/other#21'])
  })

  it('closes what it started when the agents’ quota stops the round', async () => {
    const { d, closed } = cleanup()
    d.agent = async () => ({ ok: false, reason: 'limit', quota: { message: 'limit' } })

    expect((await runRound(d, 7)).state).toBe('blocked')

    expect(stopForQuota).toHaveBeenCalled()
    expect(closed).toEqual(['o/sandbox#11', 'o/sandbox#12', 'o/other#21'])
  })

  it('closes what it started when the round ends incomplete', async () => {
    const { d, closed } = cleanup()
    vi.mocked(settleRound).mockResolvedValueOnce({
      state: 'incomplete',
      filed: 0,
      held: 0,
      duplicate: 0,
    })

    expect((await runRound(d, 7)).state).toBe('incomplete')

    expect(closed).toEqual(['o/sandbox#11', 'o/sandbox#12', 'o/other#21'])
  })

  it('closes nothing while the round is still running or when the run throws', async () => {
    const { d, closed } = cleanup()
    vi.mocked(settleRound).mockResolvedValueOnce({
      state: 'running',
      filed: 0,
      held: 0,
      duplicate: 0,
    })

    expect((await runRound(d, 7)).state).toBe('running')

    d.agent = async () => {
      throw new Error('the sandbox provider is down')
    }
    await expect(runRound(d, 7)).rejects.toThrow('the sandbox provider is down')

    expect(closed).toEqual([])
    expect(closeStartedIssues).not.toHaveBeenCalled()
  })

  it('keeps the settled result when listing or closing fails, and still tries the other issues', async () => {
    const { d, closed } = cleanup()
    const listed = d.testIssuesSince
    d.testIssuesSince = async (repository, since) => {
      if (repository === 'o/other') throw new Error('GitHub answered 403')
      return listed(repository, since)
    }
    const close = d.closeIssue
    d.closeIssue = async (repository, number) => {
      if (number === 11) throw new Error('GitHub answered 502')
      return close(repository, number)
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await runRound(d, 7)).toEqual({ state: 'passed', filed: 0, held: 0, duplicate: 0 })

    expect(closed).toEqual(['o/sandbox#12'])
    await expect(vi.mocked(closeStartedIssues).mock.results[0].value).resolves.toEqual({
      closed: ['o/sandbox#12'],
      failed: ['o/sandbox#11: GitHub answered 502', 'o/other: GitHub answered 403'],
    })
    log.mockRestore()
  })

  it('closes nothing when no test repository is named', async () => {
    const { d, closed } = cleanup()
    d.staging.repositories = []

    await runRound(d, 7)

    expect(closed).toEqual([])
  })
})
