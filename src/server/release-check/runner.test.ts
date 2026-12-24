import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as string[])
vi.mock('./facts', () => ({
  roundProgress: async () => ({
    round: { id: 7, startedAt: new Date(), state: 'running', tag: 'v0.24.0', sha: 'b'.repeat(40) },
    journeys: [{ journey: 'release', state: 'planned' }],
    findings: [],
  }),
}))
vi.mock('./apply', () => ({
  blockRound: async (_deps: unknown, { id }: { id: number }, { reason }: { reason: string }) => {
    calls.push(`end ${id}: ${reason}`)
    return { state: 'blocked', filed: 0, held: 0, duplicate: 0 }
  },
  startJourney: async () => calls.push('start journey'),
  endJourney: async () => calls.push('end journey'),
  keepShots: async () => new Map(),
  reportFinding: async () => {},
  recordReproduction: async () => {},
  settleRound: async () => {
    calls.push('settle')
    return { state: 'passed', filed: 0, held: 0, duplicate: 0 }
  },
}))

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
  }
}

beforeEach(() => void calls.splice(0))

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
