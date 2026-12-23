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
  savePass: (db: RoundDeps['db'], _id: number, save: (tx: RoundDeps['db']) => Promise<void>) =>
    save(db),
  endRoundUnrun: async (_db: unknown, id: number, reason: string) => {
    calls.push(`end ${id}: ${reason}`)
    return true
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

function deps(preflight?: RoundDeps['preflight']): RoundDeps {
  return {
    db: {} as RoundDeps['db'],
    staging: { url: 'https://staging.example', repositories: [] },
    journeys: [JOURNEY],
    preflight,
    agent: async (_prompt, label) => {
      calls.push(`agent ${label}`)
      return { ok: true, answer: '{"passed":true,"observed":"ok","findings":[]}' }
    },
    issueClosed: async () => false,
    ensureLabels: async () => {},
    openIssue: async () => ({ number: 1, url: '' }),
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

  it('ends the round incomplete with the reason, starting no agent and settling nothing', async () => {
    const settled = await runRound(
      deps(async () => 'staging serves commit ab40351b0000, not v0.24.0 (bbbbbbbbbbbb)'),
      7,
    )
    expect(settled).toEqual({ state: 'incomplete', filed: 0, held: 0, duplicate: 0 })
    expect(calls).toEqual(['end 7: staging serves commit ab40351b0000, not v0.24.0 (bbbbbbbbbbbb)'])
  })

  it('runs as before with no staging check', async () => {
    await runRound(deps(), 7)
    expect(calls[0]).toBe('start journey')
    expect(calls).toContain('end journey')
    expect(calls.at(-1)).toBe('settle')
  })
})
