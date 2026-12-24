import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as string[])
vi.mock('./facts', () => ({
  roundProgress: async () => ({
    round: { id: 7, state: 'running', tag: 'v0.24.0', sha: 'b'.repeat(40) },
    journeys: ['release', 'enable-a-repository'].map((journey) => ({ journey, state: 'planned' })),
    findings: [],
  }),
}))
vi.mock('./apply', () => ({
  blockRound: async (_deps: unknown, { id }: { id: number }, { reason }: { reason: string }) => {
    calls.push(`end ${id}: ${reason}`)
    return { state: 'blocked', filed: 0, held: 0, duplicate: 0 }
  },
  startJourney: async () => calls.push('start journey'),
  endJourney: vi.fn(async () => calls.push('end journey')),
  keepShots: async () => new Map(),
  reportFinding: vi.fn(),
  recordReproduction: async () => {},
  settleRound: async () => {
    calls.push('settle')
    return { state: 'passed', filed: 0, held: 0, duplicate: 0 }
  },
}))

import { endJourney, reportFinding } from './apply'
import { JOURNEYS } from './journeys'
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
    issueClosed: async () => false,
    ensureLabels: async () => {},
    openIssue: async () => ({ number: 1, url: '' }),
    readIssue: async () => ({ title: '', body: '' }),
    updateIssue: async () => {},
    findComment: async () => undefined,
    updateComment: async () => {},
    comment: async () => {},
    reopenIssue: async () => {},
  }
}

beforeEach(() => {
  calls.splice(0)
  vi.clearAllMocks()
})

describe('enabling a repository', () => {
  const setup = JOURNEYS.find((journey) => journey.key === 'enable-a-repository')!
  async function runSetup(answer: object) {
    const d = deps(async () => undefined)
    d.journeys = [setup]
    d.agent = async (_, label) => ({
      ok: true,
      answer: JSON.stringify(label === 'explorer' ? { findings: [] } : answer),
    })
    await runRound(d, 7)
    return vi.mocked(endJourney).mock.calls[0][3]
  }

  const fixture = { saw: 'FAILED: release check intentionally fails' }

  it('keeps the evidence and leaves setup unknown when only a deliberately red fixture exists', async () => {
    const observed = 'No suitable test repository remained.'
    const result = await runSetup({
      prepared: false,
      passed: false,
      observed,
      evidence: [fixture],
      findings: [],
    })
    expect(result).toMatchObject({ passed: undefined, observed, evidence: [fixture] })
    expect(reportFinding).not.toHaveBeenCalled()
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
})
