import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { releaseCheckFinding, releaseCheckRound } from '../db/schema'
import { endJourney, reportFinding, startRound } from '../release-check/apply'
import { JOURNEYS as KNOWN } from '../release-check/journeys'

import { releaseCheckBoard } from './release-check-board'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table release_check_finding, release_check_journey, release_check_round restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

const ENV = { mode: 'trial' as const, staging: true }
const JOURNEYS = [
  { key: 'release', title: 'Release', steps: ['Ask.'], oracle: 'A tag appears.' },
  { key: 'send-work-back', title: 'Send back', steps: ['Ask.'], oracle: 'It runs again.' },
]

async function round(repository: string, tag: string) {
  const release = { tag, sha: `sha-${tag}`, at: new Date() }
  const decision = { action: 'start' as const, release, skipped: [] }
  const started = await startRound(getDb(), repository, 'trial', decision, JOURNEYS)
  return started!.id
}

describe('the release check board', () => {
  it('is empty, with how it is set, before any round', async () => {
    expect(await releaseCheckBoard(getDb(), 'o/factory', { mode: 'off', staging: false })).toEqual({
      repository: 'o/factory',
      mode: 'off',
      staging: false,
      rounds: [],
    })
  })

  it('lists the rounds of the repository newest first, each with its own journeys and findings', async () => {
    const first = await round('o/factory', 'v1.0.0')
    await endJourney(getDb(), first, 'release', {
      passed: false,
      observed: 'no tag',
      evidence: [{ kind: 'step', by: 'journey:release', saw: 'No tag.', shotId: 5 }],
    })
    await reportFinding(getDb(), first, {
      source: 'release',
      title: 'The tag is missing',
      severity: 'high',
      steps: '1. Ask.',
      expected: 'A tag appears.',
      actual: 'No tag appears.',
    })
    await getDb()
      .update(releaseCheckRound)
      .set({ state: 'found', endedAt: new Date(), reason: 'staging served another commit' })
    const second = await round('o/factory', 'v1.1.0')
    await round('o/other', 'v9.0.0')

    const board = await releaseCheckBoard(getDb(), 'o/factory', ENV)

    expect(board.rounds.map((r) => [r.id, r.tag, r.state])).toEqual([
      [second, 'v1.1.0', 'running'],
      [first, 'v1.0.0', 'found'],
    ])
    expect(board.rounds.map((r) => r.reason)).toEqual([null, 'staging served another commit'])
    expect(board.rounds[1].journeys).toEqual([
      {
        journey: 'release',
        title: 'Release what was delivered',
        state: 'failed',
        oracle: 'A tag appears.',
        observed: 'no tag',
        steps: [...KNOWN.find((j) => j.key === 'release')!.steps],
        evidence: [
          { kind: 'step', by: 'journey:release', did: null, saw: 'No tag.', url: null, shotId: 5 },
        ],
      },
      {
        journey: 'send-work-back',
        title: 'Send work back with a note',
        state: 'planned',
        oracle: 'It runs again.',
        observed: null,
        steps: [...KNOWN.find((j) => j.key === 'send-work-back')!.steps],
        evidence: [],
      },
    ])
    expect(board.rounds[1].findings).toMatchObject([
      {
        source: 'release',
        title: 'The tag is missing',
        severity: 'high',
        state: 'found',
        steps: '1. Ask.',
        evidence: [],
        refusal: null,
      },
    ])
    expect(board.rounds[0].findings).toEqual([])
  })

  it('says why the trust layer refused to file a held finding (#2019)', async () => {
    const id = await round('o/factory', 'v1.0.0')
    await reportFinding(getDb(), id, {
      source: 'release',
      title: 'The tag is missing',
      severity: 'high',
      steps: '1. Ask.',
      expected: 'A tag appears.',
      actual: 'No tag appears.',
    })
    await getDb().update(releaseCheckFinding).set({
      state: 'held',
      refusedPolicy: 'pii_exposure',
      refusedReason: 'Looks like a phone number.',
    })

    const board = await releaseCheckBoard(getDb(), 'o/factory', ENV)

    expect(board.rounds[0].findings).toMatchObject([
      {
        state: 'held',
        refusal: { policy: 'pii_exposure', reason: 'Looks like a phone number.' },
      },
    ])
  })

  it('shows at most the newest rounds it was asked for', async () => {
    for (const tag of ['v1.0.0', 'v1.1.0', 'v1.2.0']) {
      await round('o/factory', tag)
      await getDb().update(releaseCheckRound).set({ state: 'passed', endedAt: new Date() })
    }

    const board = await releaseCheckBoard(getDb(), 'o/factory', ENV, 2)

    expect(board.rounds.map((r) => r.tag)).toEqual(['v1.2.0', 'v1.1.0'])
  })
})
