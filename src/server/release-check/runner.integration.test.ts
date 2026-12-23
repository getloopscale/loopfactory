import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
  releaseCheckShot,
} from '../db/schema'

import { NonRetryableError } from 'loopzero/server/jobs'
import { jobBackend } from '../factory/job-backend'
import * as production from './deps'
import roundJob from '../jobs/release-check-round'
import { endJourney, startRound } from './apply'
import type { Journey } from './journeys'
import { ROUND_LIMIT_MS } from './decide'
import { runRound, type AgentRun, type RoundDeps } from './runner'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query(
    'truncate table loopzero_jobs, release_check_shot, release_check_finding, release_check_journey, release_check_round, failure_signature restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

const JOURNEYS: Journey[] = [
  { key: 'release', title: 'Release', steps: ['Ask for a release.'], oracle: 'A tag appears.' },
  { key: 'send-work-back', title: 'Send back', steps: ['Ask.'], oracle: 'It runs again.' },
]
const PASSED = '{"passed":true,"observed":"As the oracle says."}'
const NOTHING = '{"findings":[]}'
const SEEN = {
  title: 'The tag is missing',
  severity: 'high',
  steps: '1. Ask for a release.',
  expected: 'A tag appears.',
  actual: 'No tag appears.',
}

async function round(mode: 'trial' | 'auto' = 'auto') {
  const release = { tag: 'v1.0.0', sha: 'sha-1', at: new Date() }
  const decision = { action: 'start' as const, release, skipped: [] }
  return (await startRound(getDb(), 'o/factory', mode, decision, JOURNEYS))!.id
}

/** Deps whose agent answers by the label of the pass, and a GitHub that opens issues from #100. */
function deps(answers: Record<string, AgentRun | string>) {
  const passes: string[] = []
  const opened: string[] = []
  const round: RoundDeps = {
    db: getDb(),
    staging: { url: 'https://staging.example', repositories: ['o/playground'] },
    journeys: JOURNEYS,
    agent: async (_prompt, label) => {
      passes.push(label)
      const answer = answers[label] ?? answers[label.split(':')[0]] ?? PASSED
      return typeof answer === 'string' ? { ok: true, answer } : answer
    },
    issueClosed: async () => false,
    ensureLabels: async () => {},
    openIssue: async (_repo, issue) => {
      opened.push(issue.title)
      return { number: 99 + opened.length, url: 'https://example' }
    },
    comment: async () => {},
    reopenIssue: async () => {},
  }
  return { round, passes, opened }
}

const journeys = async () =>
  (await getDb().select().from(releaseCheckJourney).orderBy(releaseCheckJourney.id)).map((j) => [
    j.journey,
    j.state,
  ])
const findings = async () =>
  (await getDb().select().from(releaseCheckFinding).orderBy(releaseCheckFinding.id)).map((f) => [
    f.source,
    f.title,
    f.state,
  ])

describe('running a release check round', () => {
  it('ends incomplete with the reason, and runs no agent, when staging serves another commit', async () => {
    const id = await round()
    const { round: d, passes } = deps({})
    const asked: unknown[] = []
    d.preflight = async (r) => {
      asked.push(r)
      return 'staging serves commit ab40351b0000, not v1.0.0 (sha-1)'
    }

    expect(await runRound(d, id)).toEqual({ state: 'incomplete', filed: 0, held: 0, duplicate: 0 })

    expect(asked).toEqual([{ tag: 'v1.0.0', sha: 'sha-1' }])
    expect(passes).toEqual([])
    const [row] = await getDb().select().from(releaseCheckRound)
    expect(row).toMatchObject({
      state: 'incomplete',
      reason: 'staging serves commit ab40351b0000, not v1.0.0 (sha-1)',
    })
    expect(row.endedAt).not.toBeNull()
    expect(await journeys()).toEqual([
      ['release', 'planned'],
      ['send-work-back', 'planned'],
    ])
  })

  it('runs the round when staging serves the tag', async () => {
    const id = await round()
    const { round: d, passes } = deps({ explorer: NOTHING })
    d.preflight = async () => undefined

    expect((await runRound(d, id)).state).toBe('passed')
    expect(passes).toHaveLength(3)
    const [row] = await getDb().select().from(releaseCheckRound)
    expect(row.reason).toBeNull()
  })

  it('passes when every journey passed and the explorer saw nothing', async () => {
    const id = await round()
    const { round: d, passes, opened } = deps({ explorer: NOTHING })

    expect((await runRound(d, id)).state).toBe('passed')

    expect(passes).toEqual(['journey:release', 'journey:send-work-back', 'explorer'])
    expect(await journeys()).toEqual([
      ['release', 'passed'],
      ['send-work-back', 'passed'],
    ])
    expect(opened).toEqual([])
  })

  it('files a finding only after a second agent reproduced it', async () => {
    const id = await round()
    const {
      round: d,
      passes,
      opened,
    } = deps({
      'journey:release': JSON.stringify({ passed: false, observed: 'No tag.', findings: [SEEN] }),
      explorer: NOTHING,
      reproduce: '{"reproduced":true,"observed":"Same: no tag."}',
    })

    const settled = await runRound(d, id)

    expect(settled).toMatchObject({ state: 'found', filed: 1 })
    expect(passes.at(-1)).toBe('reproduce:1')
    expect(opened).toEqual(['release: The tag is missing'])
    const [row] = await getDb().select().from(releaseCheckFinding)
    expect(row.evidence).toEqual([{ kind: 'second_pass', by: 'reproduce:1', saw: 'Same: no tag.' }])
  })

  it.each([false, true])(
    'preserves one filing retry after a lost lease (second failure %s)',
    async (twice) => {
      const roundId = await round()
      const {
        round: d,
        opened,
        passes,
      } = deps({
        explorer: JSON.stringify({ findings: [SEEN] }),
        reproduce: '{"reproduced":true,"observed":"Same."}',
      })
      const failure = new Error('GitHub answered 502')
      const open = vi.fn(d.openIssue).mockRejectedValueOnce(failure)
      if (twice) open.mockRejectedValueOnce(failure)
      d.openIssue = open
      const mock = vi.spyOn(production, 'roundDeps').mockReturnValue(d)
      const backend = jobBackend()
      const name = 'release-check-round'
      const input = { roundId }
      const { jobId } = await backend.enqueue({ name, input })
      const take = async () =>
        (await backend.dequeue({ maxAttemptsByName: { [name]: roundJob.maxAttempts } }))[0]
      const deliver = (attempt: number) =>
        roundJob.handler({ input, attempt, extendLease: async () => {} } as Parameters<
          typeof roundJob.handler
        >[0])
      try {
        expect(await take()).toMatchObject({ jobId, attempts: 1 })
        await getPool().query(
          "update loopzero_jobs set locked_until=now()-interval '1 second' where id=$1",
          [jobId],
        )
        expect(await take()).toMatchObject({ jobId, attempts: 2 })
        await expect(deliver(2)).rejects.toBe(failure)
        await backend.nack(jobId, {
          error: failure.message,
          maxAttempts: roundJob.maxAttempts,
          retryAfterSeconds: 0,
        })
        expect(await take()).toMatchObject({ jobId, attempts: 3 })
        if (twice) {
          await expect(deliver(3)).rejects.toBeInstanceOf(NonRetryableError)
          expect(opened).toEqual([])
        } else {
          await deliver(3)
          expect(opened).toEqual(['explorer: The tag is missing'])
          expect((await getDb().select().from(releaseCheckRound))[0].state).toBe('found')
        }
        expect(passes).toHaveLength(4)
        expect(open).toHaveBeenCalledTimes(2)
      } finally {
        mock.mockRestore()
      }
    },
  )

  it('resumes filing after an interrupted worker’s signature claim expires without rerunning agents', async () => {
    const id = await round()
    const {
      round: d,
      opened,
      passes,
    } = deps({
      explorer: JSON.stringify({ findings: [SEEN] }),
      reproduce: '{"reproduced":true,"observed":"Same."}',
    })
    const [row] = await getDb().select().from(releaseCheckRound)
    // The claim expires with one minute of the round left.
    const started = +row.startedAt + ROUND_LIMIT_MS - 6 * 60_000
    let clock = started + 120_000
    d.now = () => new Date(clock)
    const agent = d.agent
    d.agent = async (prompt, label) => {
      if (label.startsWith('reproduce:')) {
        await getPool().query(
          "insert into failure_signature (signature,repository,filed_at) select signature,'o/factory',$1 from release_check_finding",
          [new Date(started)],
        )
      }
      return agent(prompt, label)
    }
    d.wait = async () => {
      throw new Error('worker stopped')
    }
    await expect(runRound(d, id)).rejects.toThrow('worker stopped')
    d.preflight = async () => 'staging has moved since the last agent'
    let waits = 0
    d.wait = async (ms) => {
      expect(opened).toEqual([])
      expect(++waits).toBe(1)
      clock += ms
    }
    expect(await runRound(d, id)).toMatchObject({ state: 'found', filed: 1 })
    expect(waits).toBe(1)
    expect(opened).toHaveLength(1)
    expect(passes).toHaveLength(4)
  })
  it('files nothing for a finding the second agent did not see', async () => {
    const id = await round()
    const { round: d, opened } = deps({
      explorer: JSON.stringify({ findings: [{ ...SEEN, title: 'A flicker' }] }),
      reproduce: '{"reproduced":false,"observed":"It looked fine."}',
    })

    expect((await runRound(d, id)).state).toBe('passed')
    expect(await findings()).toEqual([['explorer', 'A flicker', 'not_reproduced']])
    expect(opened).toEqual([])
  })

  it('makes a finding of a failed journey whose agent named none', async () => {
    const id = await round()
    const { round: d } = deps({
      'journey:release': '{"passed":false,"observed":"The page stayed empty."}',
      explorer: NOTHING,
      reproduce: '{"reproduced":true,"observed":"Empty here too."}',
    })

    await runRound(d, id)

    const [row] = await getDb().select().from(releaseCheckFinding)
    expect(row).toMatchObject({
      source: 'release',
      title: 'Release: the journey did not end as it must',
      expected: 'A tag appears.',
      actual: 'The page stayed empty.',
      state: 'filed',
    })
  })

  it('leaves a journey unknown when its agent did not answer, and the round incomplete', async () => {
    const id = await round()
    const { round: d } = deps({
      'journey:release': { ok: false, reason: 'the sandbox timed out' },
      'journey:send-work-back': 'I think it worked.',
      explorer: NOTHING,
    })

    expect((await runRound(d, id)).state).toBe('incomplete')

    expect(await journeys()).toEqual([
      ['release', 'unknown'],
      ['send-work-back', 'unknown'],
    ])
    const [row] = await getDb().select().from(releaseCheckJourney)
    expect(row.observed).toBe('The agent did not finish: the sandbox timed out')
  })

  it('does not count a second agent that did not answer as a reproduction', async () => {
    const id = await round()
    const { round: d, opened } = deps({
      explorer: JSON.stringify({ findings: [SEEN] }),
      reproduce: { ok: false, reason: 'quota' },
    })

    await runRound(d, id)

    expect(await findings()).toEqual([['explorer', 'The tag is missing', 'not_reproduced']])
    expect(opened).toEqual([])
  })

  it('goes on from where a stopped run left off, without running an ended journey again', async () => {
    const id = await round()
    await endJourney(getDb(), id, 'release', { passed: true, observed: 'ok' })
    const { round: d, passes } = deps({ explorer: NOTHING })
    const targets: string[] = []
    d.preflight = async (r) => {
      targets.push(r.sha)
      return undefined
    }
    await runRound(d, id)
    expect(targets).toEqual(['sha-1'])
    expect(passes).toEqual(['journey:send-work-back', 'explorer'])
  })

  it.each([1, 2])(
    'resumes at reproduction %i without repeating exploration or filing twice',
    async (stop) => {
      const id = await round()
      const {
        round: d,
        passes,
        opened,
      } = deps({
        explorer: JSON.stringify({
          findings: [
            SEEN,
            { ...SEEN, title: 'Wrong owner', actual: 'Wrong account', steps: 'Open settings' },
          ],
        }),
        reproduce: '{"reproduced":true,"observed":"Same."}',
      })
      const agent = d.agent
      d.agent = async (prompt, label) => {
        if (label === 'reproduce:' + stop) throw new Error('worker stopped')
        return agent(prompt, label)
      }
      await expect(runRound(d, id)).rejects.toThrow('worker stopped')
      expect(await findings()).toHaveLength(2)
      d.agent = agent
      const result = await runRound(d, id)
      expect(passes).toEqual([
        'journey:release',
        'journey:send-work-back',
        'explorer',
        'reproduce:1',
        'reproduce:2',
      ])
      expect(await findings()).toHaveLength(2)
      expect(result).toMatchObject({ state: 'found', filed: 2 })
      expect(opened).toHaveLength(2)
    },
  )
  it.each([true, false])(
    'remembers exploration with no findings on redelivery (answered %s)',
    async (answered) => {
      const id = await round()
      const { round: d, passes } = deps({
        'journey:release': JSON.stringify({ passed: false, observed: 'No tag', findings: [SEEN] }),
        explorer: answered ? NOTHING : { ok: false, reason: 'no answer' },
        reproduce: '{"reproduced":true,"observed":"Same."}',
      })
      const agent = d.agent
      d.agent = async (prompt, label) => {
        if (label.startsWith('reproduce:')) throw new Error('interrupted')
        return agent(prompt, label)
      }
      await expect(runRound(d, id)).rejects.toThrow('interrupted')
      const [saved] = await getDb().select().from(releaseCheckRound)
      expect(saved.explorationAnswered).toBe(answered)
      d.agent = agent
      expect(await runRound(d, id)).toMatchObject({ state: 'found', filed: 1 })
      expect(passes.filter((label) => label === 'explorer')).toHaveLength(1)
    },
  )
  it('refuses a round that already ended', async () => {
    const id = await round()
    await getDb().update(releaseCheckRound).set({ state: 'passed', endedAt: new Date() })
    const { round: d, passes } = deps({})

    await expect(runRound(d, id)).rejects.toThrow('already ended as passed')
    expect(passes).toEqual([])
  })

  it('holds what it reproduced in trial and opens no issue', async () => {
    const id = await round('trial')
    const { round: d, opened } = deps({
      explorer: JSON.stringify({ findings: [SEEN] }),
      reproduce: '{"reproduced":true,"observed":"Same."}',
    })

    expect(await runRound(d, id)).toMatchObject({ state: 'found', held: 1, filed: 0 })
    expect(opened).toEqual([])
  })

  it('keeps the evidence of each pass with its screenshots, on the journey and on the finding', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const step = {
      did: 'Asked for a release.',
      saw: 'No tag.',
      url: 'https://staging.example/work',
    }
    const id = await round('trial')
    const { round: d } = deps({
      'journey:release': {
        ok: true,
        answer: JSON.stringify({
          passed: false,
          observed: 'No tag.',
          evidence: [{ ...step, shot: '01-release.png' }],
          findings: [{ ...SEEN, evidence: [{ ...step, shot: '02-no-tag.png' }] }],
        }),
        shots: [
          { name: '01-release.png', png },
          { name: '02-no-tag.png', png },
          { name: '03-extra.png', png },
          { name: '04-not-an-image.png', png: Buffer.from('<html>') },
        ],
      },
      explorer: NOTHING,
      reproduce: {
        ok: true,
        answer: JSON.stringify({
          reproduced: true,
          observed: 'The same.',
          evidence: [{ ...step, shot: '01-again.png' }],
        }),
        shots: [{ name: '01-again.png', png }],
      },
    })

    await runRound(d, id)

    const shots = await getDb().select().from(releaseCheckShot).orderBy(releaseCheckShot.id)
    expect(shots.map((s) => [s.pass, s.name])).toEqual([
      ['journey:release', '01-release.png'],
      ['journey:release', '02-no-tag.png'],
      ['journey:release', '03-extra.png'],
      ['reproduce:1', '01-again.png'],
    ])
    expect(shots[0].png.equals(png)).toBe(true)
    const [journey] = await getDb()
      .select()
      .from(releaseCheckJourney)
      .orderBy(releaseCheckJourney.id)
    expect(journey.evidence).toEqual([
      { kind: 'step', by: 'journey:release', ...step, shotId: shots[0].id },
      { kind: 'step', by: 'journey:release', saw: 'Screenshot 03-extra.png', shotId: shots[2].id },
    ])
    const [finding] = await getDb().select().from(releaseCheckFinding)
    expect(finding.evidence).toEqual([
      { kind: 'step', by: 'journey:release', ...step, shotId: shots[1].id },
      { kind: 'second_pass', by: 'reproduce:1', saw: 'The same.' },
      { kind: 'second_pass', by: 'reproduce:1', ...step, shotId: shots[3].id },
    ])
  })

  it('keeps the screenshots of an agent that did not answer, on its journey', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9])
    const id = await round('trial')
    const { round: d } = deps({
      'journey:release': { ok: false, reason: 'it timed out', shots: [{ name: '01.png', png }] },
      explorer: NOTHING,
    })

    await runRound(d, id)

    const [journey] = await getDb()
      .select()
      .from(releaseCheckJourney)
      .orderBy(releaseCheckJourney.id)
    expect(journey.state).toBe('unknown')
    expect(journey.evidence).toMatchObject([{ by: 'journey:release', saw: 'Screenshot 01.png' }])
  })
})
