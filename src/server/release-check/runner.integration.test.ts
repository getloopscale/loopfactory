import { and, eq, isNull } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { UNFINISHED_CLAIM_MS } from '../coordinator/file-once'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  failureSignature,
  ingress,
  question,
  task,
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
  releaseCheckShot,
  setting,
} from '../db/schema'
import { endPause, pauseOnRefusal } from '../factory/provider-pause-store'
import { withdrawTask } from '../ingest/withdraw'

import {
  blockRound,
  endExpiredRounds,
  endJourney,
  startRound,
  reportFinding,
  recordReproduction,
  settleRound,
} from './apply'
import { runCanary } from './canary'
import { ROUND_LIMIT_MS, MAX_ISSUES_PER_ROUND } from './decide'
import { QUOTA_PAUSE_KEY, readQuotaPause, roundProgress } from './facts'
import { JOURNEYS as catalogue, type Journey } from './journeys'
import { runRound, type AgentRun, type RoundDeps } from './runner'
import { PREREQUISITES, stagingPreflight } from './staging'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await endPause(getDb())
  await getDb().delete(setting).where(eq(setting.key, QUOTA_PAUSE_KEY))
  await getPool().query(
    'truncate table release_check_shot, release_check_finding, release_check_journey, release_check_round, failure_signature restart identity cascade',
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

async function round(mode: 'trial' | 'auto' = 'auto', tag = 'v1.0.0', journeys = JOURNEYS) {
  const release = { tag, sha: 'sha-1', at: new Date() }
  const decision = { action: 'start' as const, release, skipped: [] }
  return (await startRound(getDb(), 'o/factory', mode, decision, journeys))!.id
}

/** Deps whose agent answers by the label of the pass, and a GitHub that opens issues from #100. */
function deps(answers: Record<string, AgentRun | string>) {
  const passes: string[] = []
  const opened: string[] = []
  const round: RoundDeps = {
    db: getDb(),
    staging: { url: 'https://staging.example', repositories: ['o/playground'] },
    journeys: JOURNEYS,
    preflight: async () => undefined,
    agent: async (_prompt, label) => {
      passes.push(label)
      const answer = answers[label] ?? answers[label.split(':')[0]] ?? PASSED
      return typeof answer === 'string' ? { ok: true, answer } : answer
    },
    openIssues: async () => [],
    contains: async () => false,
    issuesSince: async () => [],
    issueClosed: async () => false,
    ensureLabels: async () => {},
    openIssue: async (_repo, issue) => {
      opened.push(issue.title)
      return { number: 99 + opened.length, url: 'https://example' }
    },
    readIssue: async () => ({ title: '', body: '' }),
    updateIssue: async () => {},
    findComment: async () => undefined,
    updateComment: async () => {},
    comment: async () => {},
    reopenIssue: async () => {},
    testIssuesSince: async () => [],
    closeIssue: async () => {},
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
  it('blocks a queued round before preflight without filing an environment issue', async () => {
    const id = await round()
    const { round: d, passes, opened } = deps({})
    const reason = '403: team is blocked: credit_exhausted'
    await pauseOnRefusal(getDb(), reason)
    try {
      d.preflight = vi.fn(async () => undefined)
      expect(await runRound(d, id)).toMatchObject({ state: 'blocked', filed: 0 })
      expect((await roundProgress(getDb(), id)).round).toMatchObject({
        state: 'blocked',
        reason,
        endedAt: expect.any(Date),
      })
      expect(d.preflight).not.toHaveBeenCalled()
      expect(passes).toEqual([])
      expect(opened).toEqual([])
    } finally {
      await endPause(getDb())
    }
  })

  it('ends blocked with the reason, and runs no agent, when staging serves another commit', async () => {
    const id = await round()
    const { round: d, passes } = deps({})
    const asked: unknown[] = []
    d.preflight = async (r) => {
      asked.push(r)
      return { step: 'health', reason: 'staging serves commit ab40351b0000, not v1.0.0 (sha-1)' }
    }

    expect(await runRound(d, id)).toEqual({ state: 'blocked', filed: 1, held: 0, duplicate: 0 })

    expect(asked).toEqual([{ tag: 'v1.0.0', sha: 'sha-1' }])
    expect(passes).toEqual([])
    const [row] = await getDb().select().from(releaseCheckRound)
    expect(row).toMatchObject({
      state: 'blocked',
      reason:
        'health: staging serves commit ab40351b0000, not v1.0.0 (sha-1) Environment issue #100.',
    })
    expect(row.endedAt).not.toBeNull()
    expect(await journeys()).toEqual([
      ['release', 'planned'],
      ['send-work-back', 'planned'],
    ])
  })

  it('blocks an unleased canary and names the same open environment issue next round', async () => {
    const { round: d, passes } = deps({})
    const issues: unknown[] = []
    d.openIssue = async (_, issue) => {
      issues.push(issue)
      return { number: 100, url: '' }
    }
    let time = 0
    let number = 0
    const repository = 'o/playground'
    const fetcher: typeof fetch = async (url) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/jobs'))
        return Response.json({ repository, number: ++number, started: true })
      const task = { repository, id: number, issueNumber: number }
      if (path.endsWith('/tasks')) return Response.json({ tasks: [task] })
      return Response.json({ task, timeline: [{ stage: 'intake' }] })
    }
    d.preflight = (release) =>
      stagingPreflight(
        {
          served: async () => ({ commit: release.sha }),
          setup: async () => ({
            report: {
              ready: true,
              items: PREREQUISITES.map((id) => ({
                id,
                label: id,
                status: 'ok' as const,
                detail: '',
              })),
            },
          }),
          repositories: async () => ({
            repositories: [{ fullName: repository, enabled: true, reachable: true }],
          }),
          testRepositories: [repository],
          canary: (repo) =>
            runCanary({ url: d.staging.url, key: 'lfk_test' }, repo, number + 1, {
              fetcher,
              now: () => time,
              sleep: async (ms) => void (time += ms),
            }),
        },
        release,
      )
    expect(await runRound(d, await round())).toMatchObject({ state: 'blocked', filed: 1 })
    expect(await runRound(d, await round('auto', 'v1.0.1'))).toMatchObject({
      state: 'blocked',
      filed: 0,
      duplicate: 1,
    })
    expect(issues).toEqual([expect.objectContaining({ labels: ['release-check'] })])
    expect(await getDb().select().from(failureSignature)).toMatchObject([
      { signature: 'release-check:environment:canary', issueNumber: 100 },
    ])
    const rows = await getDb().select().from(releaseCheckRound).orderBy(releaseCheckRound.id)
    expect(rows[1].reason).toContain(
      'canary: Timed out after 10 minutes waiting to see a worker reach sandbox for o/playground#2. Environment issue #100',
    )
    expect(passes).toEqual([])
    expect((await journeys()).every(([, state]) => state === 'planned')).toBe(true)
    expect(await findings()).toEqual([])
  })

  it('recovers the open environment issue next round after GitHub lost the creation response', async () => {
    const { round: d, passes } = deps({})
    const signature = 'release-check:environment:canary'
    const issues = [
      { number: 12, body: signature + '-other' },
      { number: 13, body: 'See ' + signature },
    ]
    const posts: string[][] = []
    d.preflight = async () => ({ step: 'canary', reason: 'No worker reached sandbox.' })
    d.openIssues = async () => issues
    d.openIssue = async (_, issue) => {
      posts.push(issue.labels ?? [])
      issues.push({ number: 100, body: issue.body })
      throw new Error('Lost response after GitHub created the issue')
    }
    expect((await runRound(d, await round())).state).toBe('blocked')
    expect(await runRound(d, await round('auto', 'v1.0.1'))).toMatchObject({
      state: 'blocked',
      filed: 0,
      duplicate: 1,
    })
    expect(posts).toEqual([['release-check']])
    expect(await getDb().select().from(failureSignature)).toMatchObject([
      { signature, issueNumber: 100 },
    ])
    const rows = await getDb().select().from(releaseCheckRound).orderBy(releaseCheckRound.id)
    expect(rows[1].reason).toContain('Environment issue #100.')
    expect(passes).toEqual([])
    expect(await findings()).toEqual([])
  })

  it('names an open issue while its number is unrecorded and restores it when the claim expires', async () => {
    const { round: d, opened } = deps({})
    const signature = 'release-check:environment:setup'
    const filedAt = new Date()
    await getDb().insert(failureSignature).values({ repository: 'o/factory', signature, filedAt })
    d.openIssues = async () => [
      { number: 123, body: 'Earlier round.\r\n\r\n' + signature + '\r\n' },
    ]
    d.preflight = async () => ({ step: 'setup', reason: 'Webhook unavailable' })
    for (const age of [0, UNFINISHED_CLAIM_MS + 1]) {
      d.now = () => new Date(filedAt.getTime() + age)
      expect(await runRound(d, await round('auto', 'v1.0.' + age))).toMatchObject({
        state: 'blocked',
        filed: 0,
        duplicate: 1,
      })
    }
    expect(opened).toEqual([])
    const rows = await getDb().select().from(releaseCheckRound)
    for (const row of rows) expect(row.reason).toContain('Environment issue #123.')
    expect(await getDb().select().from(failureSignature)).toMatchObject([
      { signature, issueNumber: 123 },
    ])
  })

  it('does not create an environment issue when the open issues cannot be checked', async () => {
    const { round: d, opened } = deps({})
    d.openIssues = async () => {
      throw new Error('GitHub unavailable')
    }
    d.preflight = async () => ({ step: 'setup', reason: 'Webhook unavailable' })
    expect(await runRound(d, await round())).toMatchObject({ state: 'blocked', filed: 0 })
    expect(opened).toEqual([])
    const [row] = await getDb().select().from(releaseCheckRound)
    expect(row.reason).toContain('Could not file or look up the environment issue.')
  })

  it('records a failed setup in trial without filing', async () => {
    const { round: d, passes, opened } = deps({})
    const lookups: string[] = []
    d.openIssues = async (repository) => {
      lookups.push(repository)
      return []
    }
    d.preflight = async () => ({ step: 'setup', reason: 'Webhook unavailable' })
    expect(await runRound(d, await round('trial'))).toMatchObject({ state: 'blocked', filed: 0 })
    expect(passes).toEqual([])
    expect(opened).toEqual([])
    expect(lookups).toEqual([])
    expect(await getDb().select().from(failureSignature)).toEqual([])
    expect(await getDb().select().from(releaseCheckRound)).toMatchObject([
      { reason: 'setup: Webhook unavailable' },
    ])
  })

  it('keeps the early exit reason even when preflight throws and GitHub fails', async () => {
    const { round: d, passes } = deps({})
    d.preflight = async () => {
      throw new Error('panel unreachable Authorization: Bearer owner-secret')
    }
    d.openIssue = async () => {
      throw new Error('offline')
    }
    expect(await runRound(d, await round())).toMatchObject({ state: 'blocked', filed: 0 })
    const [row] = await getDb().select().from(releaseCheckRound)
    expect(row.reason).toContain('preflight: panel unreachable [redacted]')
    expect(row.reason).not.toContain('owner-secret')
    expect(row.endedAt).not.toBeNull()
    expect(passes).toEqual([])
  })

  it('keeps unavailable prerequisites unknown even with explicit or fallback findings', async () => {
    const gated = catalogue.filter((j) => j.requiresTask)
    const { round: d, opened } = deps({
      journey: JSON.stringify({
        prepared: false,
        passed: false,
        observed: 'No task',
        evidence: [{ saw: 'Empty inbox' }],
        findings: [SEEN],
      }),
      'journey:release': JSON.stringify({
        passed: false,
        observed: 'None delivered',
        evidence: [{ saw: 'Empty board' }],
      }),
      explorer: NOTHING,
    })
    d.journeys = gated
    expect((await runRound(d, await round('auto', 'v1.0.0', gated))).state).toBe('incomplete')
    const rows = await getDb().select().from(releaseCheckJourney)
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.state).toBe('unknown')
      expect(row.observed).toContain('no such task to work on')
      expect(row.evidence).toHaveLength(1)
    }
    expect(await findings()).toEqual([])
    expect(opened).toEqual([])
  })

  it('keeps a prepared release unknown when GitHub sign-in prevents verification', async () => {
    const selected = catalogue.filter((j) => j.key === 'release')
    const observed =
      'Task #81 released as v0.1.5. GitHub required sign-in to check the issue and tag.'
    const evidence = [{ saw: 'Release v0.1.5' }, { saw: 'Sign in' }]
    const {
      round: d,
      passes,
      opened,
    } = deps({
      'journey:release': JSON.stringify({
        prepared: true,
        githubUnavailable: true,
        passed: false,
        findings: [],
        observed,
        evidence,
      }),
      explorer: NOTHING,
    })
    d.journeys = selected
    const id = await round('auto', 'v1.0.0', selected)
    expect((await runRound(d, id)).state).toBe('incomplete')
    const [row] = await getDb().select().from(releaseCheckJourney)
    expect(row).toMatchObject({ state: 'unknown', observed, evidence })
    expect(await findings()).toEqual([])
    expect(passes).toEqual(['journey:release', 'explorer'])
    expect(opened).toEqual([])
  })

  it('records a staging outage after preflight as unknown without explicit or fallback findings', async () => {
    const outage = {
      environmentUnavailable: true,
      observed: 'Staging stopped answering.',
      evidence: [{ saw: 'Connection refused' }],
    }
    const {
      round: d,
      passes,
      opened,
    } = deps({
      'journey:release': JSON.stringify({
        ...outage,
        passed: false,
        prepared: true,
        findings: [SEEN],
      }),
      'journey:send-work-back': JSON.stringify(outage),
      'journey:issue-to-pull-request': JSON.stringify({ ...outage, passed: false, findings: [] }),
      explorer: NOTHING,
      reproduce: '{"reproduced":true,"observed":"Same outage."}',
    })
    const selected = catalogue.filter((journey) =>
      ['release', 'send-work-back', 'issue-to-pull-request'].includes(journey.key),
    )
    d.journeys = selected
    const id = await round('auto', 'v1.0.0', selected)
    expect((await runRound(d, id)).state).toBe('incomplete')
    const rows = await getDb().select().from(releaseCheckJourney)
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.state).toBe('unknown')
      expect(row.observed).toBe(outage.observed)
      expect(row.evidence).toMatchObject(outage.evidence)
    }
    expect(await findings()).toEqual([])
    expect(passes).toEqual([...selected.map((journey) => `journey:${journey.key}`), 'explorer'])
    expect(opened).toEqual([])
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

  it('cancels the task a journey left waiting on a question once the round settles (#1927)', async () => {
    const id = await round()
    const [{ startedAt }] = await getDb()
      .select({ startedAt: releaseCheckRound.startedAt })
      .from(releaseCheckRound)
      .where(eq(releaseCheckRound.id, id))
    // What the answer-a-question journey leaves on the test repository: a labelled issue whose task asked.
    const issueNumber = 1_000_000 + id
    const [delivery] = await getDb()
      .insert(ingress)
      .values({
        deliveryId: `release-check-1927-${Date.now()}-${id}`,
        event: 'issues',
        payload: {},
        outcome: 'task_created',
        code: 'test',
        reason: 'test',
      })
      .returning()
    const [waiting] = await getDb()
      .insert(task)
      .values({
        ingressId: delivery.id,
        repository: 'o/playground',
        issueNumber,
        issueTitle: 'Add a welcome line',
        stage: 'waiting',
      })
      .returning()
    await getDb()
      .insert(question)
      .values({ taskId: waiting.id, body: 'Which wording?', commentId: 'c-1', costUsd: 0 })
    const { round: d } = deps({ explorer: NOTHING })
    d.testIssuesSince = async (repository) =>
      repository === 'o/playground'
        ? [
            {
              number: issueNumber,
              labels: ['factory'],
              state: 'open',
              createdAt: new Date(startedAt.getTime() + 1),
            },
          ]
        : []
    // GitHub's `issues.closed` delivery to staging: its transaction cancels the task (`withdrawTask`).
    d.closeIssue = (repository, number) =>
      getDb().transaction((tx) =>
        withdrawTask(tx as never, {
          kind: 'issue_closed',
          repository,
          issueNumber: number,
          actorLogin: 'release-check[bot]',
        }),
      )

    expect((await runRound(d, id)).state).toBe('passed')

    const [after] = await getDb().select().from(task).where(eq(task.id, waiting.id))
    expect(after.stage).toBe('cancelled')
    const open = await getDb()
      .select({ id: question.id })
      .from(question)
      .innerJoin(task, eq(task.id, question.taskId))
      .where(and(eq(task.id, waiting.id), eq(task.stage, 'waiting'), isNull(question.answer)))
    expect(open).toEqual([])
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
      reproduce:
        '{"reproduced":true,"observed":"Same: no tag.","symptom":"wrong_state_shown","surface":"/repositories/"}',
    })

    const settled = await runRound(d, id)

    expect(settled).toMatchObject({ state: 'found', filed: 1 })
    expect(passes.at(-1)).toBe('reproduce:1')
    expect(opened).toEqual(['release: The tag is missing'])
    const [row] = await getDb().select().from(releaseCheckFinding)
    expect(row.signature).toBe('release-check:release:wrong_state_shown')
    expect(row.evidence).toEqual([
      { surface: '/repositories' },
      { kind: 'second_pass', by: 'reproduce:1', saw: 'Same: no tag.' },
    ])
  })

  it('files a prepared journey failure only after a second agent reproduced it', async () => {
    const prepared = catalogue.filter((j) => j.key === 'release')
    const id = await round('auto', 'v1.0.0', prepared)
    const {
      round: d,
      passes,
      opened,
    } = deps({
      'journey:release': JSON.stringify({
        prepared: true,
        passed: false,
        observed: 'No tag.',
        findings: [SEEN],
      }),
      explorer: NOTHING,
      reproduce: '{"reproduced":true,"observed":"Same: no tag."}',
    })

    d.journeys = prepared
    const settled = await runRound(d, id)

    expect(settled).toMatchObject({ state: 'found', filed: 1 })
    expect(passes.at(-1)).toBe('reproduce:1')
    expect(opened).toEqual(['release: The tag is missing'])
    const [row] = await getDb().select().from(releaseCheckFinding)
    expect(row.evidence).toEqual([{ kind: 'second_pass', by: 'reproduce:1', saw: 'Same: no tag.' }])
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
    const {
      round: ended,
      journeys: [row],
    } = await roundProgress(getDb(), id)
    expect(row.observed).toBe('The agent did not finish: the sandbox timed out')
    expect(ended.reason).toBe(
      'Unknown journeys: release, send-work-back. The agent did not finish: the sandbox timed out',
    )
  })

  it('blocks the round on a quota stop instead of ending it incomplete, and keeps the wait (#1558)', async () => {
    const id = await round()
    const message = "You've hit your weekly limit"
    const resumesAt = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString()
    const { round: d, passes } = deps({
      'journey:send-work-back': {
        ok: false,
        reason: `the quota ran out: ${message}`,
        quota: { message, resumesAt },
      },
    })

    expect((await runRound(d, id)).state).toBe('blocked')

    expect(passes).toEqual(['journey:release', 'journey:send-work-back'])
    expect(await journeys()).toEqual([
      ['release', 'passed'],
      ['send-work-back', 'planned'],
    ])
    const { round: ended } = await roundProgress(getDb(), id)
    expect(ended.state).toBe('blocked')
    expect(ended.reason).toBe(
      `The agents' quota ran out: ${message}. The round opens again for v1.0.0 after ${resumesAt}.`,
    )
    expect(await readQuotaPause(getDb())).toMatchObject({ until: resumesAt, reason: message })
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

    await runRound(d, id)

    expect(passes).toEqual(['journey:send-work-back', 'explorer'])
  })

  it('refuses a first delivery for an already completed round', async () => {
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
      reproduce: '{"reproduced":true,"observed":"Same.","symptom":"unlisted","surface":"/health"}',
    })

    expect(await runRound(d, id)).toMatchObject({ state: 'found', held: 1, filed: 0 })
    expect(opened).toEqual([])
    const [row] = await getDb().select().from(releaseCheckFinding)
    expect(row.signature).toBe('release-check:other:/health')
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
      { surface: '/work' },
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

describe('checking a closed finding against a release', () => {
  beforeEach(async () => {
    await getPool().query('truncate table ingress, task restart identity cascade')
  })

  const steps = '1. Open Repositories. 2. Request configuration suggestions.'
  const expected = 'The assistant suggests checks.'
  const actual = 'An error occurred.'
  const answer = (result: string, observed: string) =>
    JSON.stringify({
      completed: true,
      result,
      observed,
      evidence: [{ did: 'Requested suggestions', saw: observed, shot: '01.png' }],
    })

  async function filed(mergedSha: string | null | undefined, source = 'explorer', second?: string) {
    const first = deps({
      explorer: NOTHING,
      ...(second
        ? { [second]: JSON.stringify({ passed: false, observed: SEEN.actual, findings: [SEEN] }) }
        : {}),
      [source]: JSON.stringify({
        passed: false,
        observed: actual,
        findings: [{ ...SEEN, title: 'Missing suggestions', steps, expected, actual }],
      }),
      reproduce: JSON.stringify({
        reproduced: true,
        observed: actual,
        symptom: 'page_error',
        surface: '/repositories',
      }),
    })
    await runRound(first.round, await round())
    for (const index of first.opened.keys()) {
      if (mergedSha === undefined) break
      const issueNumber = 100 + index
      const [delivery] = await getDb()
        .insert(ingress)
        .values({
          deliveryId: `fix-${issueNumber}`,
          event: 'issues',
          payload: {},
          outcome: 'task_created',
          code: 'test',
          reason: 'test',
        })
        .returning()
      await getDb().insert(task).values({
        ingressId: delivery.id,
        repository: 'o/factory',
        issueNumber,
        issueTitle: SEEN.title,
        mergedSha,
      })
    }
    const answers: Record<string, AgentRun | string> = {
      explorer: NOTHING,
      verify: answer('expected', expected),
    }
    const { round: d, passes, opened } = deps(answers)
    d.issueClosed = async () => true
    const contains = vi.fn(async () => true)
    d.contains = contains
    const comment = vi.fn(async (_repo: string, _issue: number, _body: string) => {})
    d.comment = comment
    const reopen = vi.fn(async () => {})
    d.reopenIssue = reopen
    return { d, answers, passes, opened, contains, comment, reopen }
  }

  it.each([undefined, null, 'merge'])(
    'leaves a closed finding filed without containment of %s',
    async (sha) => {
      const { d, contains, passes, comment } = await filed(sha, 'journey:release')
      contains.mockResolvedValue(false)
      await runRound(d, await round('auto', 'v1.1.0'))
      expect(contains).toHaveBeenCalledTimes(sha ? 1 : 0)
      expect(passes).toEqual(['journey:release', 'journey:send-work-back', 'explorer'])
      expect((await findings())[0][2]).toBe('filed')
      expect(comment).not.toHaveBeenCalled()
    },
  )

  it('retries after an unreadable comparison and an unfinished pass, then verifies the exact steps', async () => {
    const { d, contains, answers, comment, reopen } = await filed('merge')
    contains.mockRejectedValueOnce(new Error('comparison unavailable'))
    await runRound(d, await round('auto', 'v1.1.0'))
    expect((await findings())[0][2]).toBe('filed')
    answers.verify = { ok: false, reason: 'stopped' }
    await runRound(d, await round('auto', 'v1.2.0'))
    expect((await findings())[0][2]).toBe('filed')
    answers.verify = '{"reproduced":false,"observed":"Could not reach the control."}'
    await runRound(d, await round('auto', 'v1.3.0'))
    expect((await findings())[0][2]).toBe('filed')
    expect(comment).not.toHaveBeenCalled()

    const id = await round('auto', 'v1.4.0')
    const agent = vi.fn(d.agent)
    d.agent = agent
    answers.verify = {
      ok: true,
      answer: answer('expected', expected),
      shots: [{ name: '01.png', png: Buffer.from('89504e470d0a1a0a01', 'hex') }],
    }
    await runRound(d, id)
    expect(contains).toHaveBeenLastCalledWith('o/factory', 'sha-1', 'merge')
    const [prompt, label] = agent.mock.calls.at(-1)!
    expect(label).toBe(`verify:1:round:${id}`)
    for (const detail of [steps, expected, actual]) expect(prompt).toContain(detail)
    const [finding] = await getDb().select().from(releaseCheckFinding)
    expect(finding).toMatchObject({ state: 'verified', checkedRoundId: id })
    expect(finding.evidence.at(-1)).toMatchObject({
      by: label,
      did: 'Requested suggestions',
      saw: expected,
      shotId: 1,
    })
    expect(comment).toHaveBeenCalledExactlyOnceWith(
      'o/factory',
      100,
      expect.stringContaining('repeated the reported steps on v1.4.0'),
    )
    expect(reopen).not.toHaveBeenCalled()
  })

  it('reopens the original issue with replay evidence even when no journey found it again', async () => {
    const { d, answers, opened, comment, reopen } = await filed('merge')
    answers.verify = answer('reproduced', actual)
    const id = await round('auto', 'v1.1.0')
    expect(await runRound(d, id)).toMatchObject({ state: 'found', duplicate: 1 })
    const rows = await getDb().select().from(releaseCheckFinding).orderBy(releaseCheckFinding.id)
    expect(rows[0]).toMatchObject({ state: 'reopened', checkedRoundId: id })
    expect(rows[1]).toMatchObject({
      state: 'duplicate',
      issueNumber: 100,
      signature: rows[0].signature,
    })
    expect(reopen).toHaveBeenCalledExactlyOnceWith('o/factory', 100)
    expect(comment).toHaveBeenCalledExactlyOnceWith(
      'o/factory',
      100,
      expect.stringContaining('Requested suggestions'),
    )
    expect(opened).toEqual([])
  })

  it.each(['before dispatch', 'during replay'])(
    'stops verification if the issue opens %s',
    async (when) => {
      const { d, passes, comment } = await filed('merge')
      let closed = true
      d.issueClosed = async () => closed
      d.contains = async () => {
        if (when === 'before dispatch') closed = false
        return true
      }
      const agent = d.agent
      d.agent = async (prompt, label) => {
        if (label.startsWith('verify:')) closed = false
        return agent(prompt, label)
      }
      await runRound(d, await round('auto', 'v1.1.0'))
      expect(passes.some((label) => label.startsWith('verify:'))).toBe(when === 'during replay')
      expect(comment).not.toHaveBeenCalled()
      const [finding] = await getDb().select().from(releaseCheckFinding)
      expect(finding).toMatchObject({ state: 'filed', checkedRoundId: null })
    },
  )

  it('does not record a recurrence if the issue opens during replay', async () => {
    const { d, answers, comment, reopen } = await filed('merge')
    answers.verify = answer('reproduced', actual)
    const agent = d.agent
    d.agent = async (prompt, label) => {
      if (label.startsWith('verify:')) d.issueClosed = async () => false
      return agent(prompt, label)
    }
    await runRound(d, await round('auto', 'v1.1.0'))
    expect(reopen).not.toHaveBeenCalled()
    expect(comment).not.toHaveBeenCalled()
    expect((await findings()).map((f) => f[2])).toEqual(['filed'])
  })

  it('keeps duplicate evidence without reopening an issue opened during a second replay', async () => {
    const { d, answers, passes, comment, reopen, opened } = await filed(
      'merge',
      'journey:release',
      'explorer',
    )
    const id = await round('auto', 'v1.1.0')
    answers[`verify:1:round:${id}`] = answer('reproduced', actual)
    answers[`verify:2:round:${id}`] = answer('inconclusive', 'Could not reach the control.')
    const agent = d.agent
    d.agent = async (prompt, label) => {
      if (label.startsWith('verify:2:')) d.issueClosed = async (_, number) => number !== 100
      return agent(prompt, label)
    }
    expect(await runRound(d, id)).toMatchObject({ state: 'found', duplicate: 1 })
    expect(passes.slice(-2)).toEqual([`verify:1:round:${id}`, `verify:2:round:${id}`])
    expect(reopen).not.toHaveBeenCalled()
    expect(opened).toEqual([])
    expect(comment).toHaveBeenCalledExactlyOnceWith(
      'o/factory',
      100,
      expect.stringContaining('Requested suggestions'),
    )
    const rows = await d.db.select().from(releaseCheckFinding).orderBy(releaseCheckFinding.id)
    expect(rows).toMatchObject([
      { state: 'filed', issueNumber: 100, checkedRoundId: null },
      { state: 'filed', issueNumber: 101, checkedRoundId: null },
      { state: 'duplicate', issueNumber: 100 },
    ])

    // Only the inconclusive replay is eligible next round. The first issue is still open.
    passes.length = 0
    comment.mockClear()
    const next = await round('auto', 'v1.2.0')
    await runRound(d, next)
    expect(passes.filter((label) => label.startsWith('verify:'))).toEqual([
      `verify:2:round:${next}`,
    ])
    expect(comment).toHaveBeenCalledExactlyOnceWith(
      'o/factory',
      101,
      expect.stringContaining('repeated the reported steps'),
    )
    expect((await findings()).map((f) => f[2])).toEqual(['filed', 'verified', 'duplicate'])
  })

  it.each(['expected', 'reproduced'])(
    'gives a recurrence priority when %s finishes first',
    async (first) => {
      const { d, reopen, opened, comment } = await filed('merge')
      const id = await round('auto', 'v1.1.0')
      const replay = (result: string): AgentRun => ({
        ok: true,
        answer: answer(result, result === 'expected' ? expected : actual),
      })
      const agent = d.agent
      d.agent = async (prompt, label) => {
        if (!label.startsWith('verify:')) return agent(prompt, label)
        // Both deliveries have read the original as filed. Finish the other replay first.
        await runRound(
          {
            ...d,
            agent: async (prompt, label) =>
              label.startsWith('verify:') ? replay(first) : agent(prompt, label),
          },
          id,
        )
        return replay(first === 'expected' ? 'reproduced' : 'expected')
      }
      await runRound(d, id)
      const rows = await getDb().select().from(releaseCheckFinding).orderBy(releaseCheckFinding.id)
      expect(rows[0]).toMatchObject({ state: 'reopened', checkedRoundId: id })
      expect(rows[1]).toMatchObject({ state: 'duplicate', issueNumber: 100 })
      expect(reopen).toHaveBeenCalledExactlyOnceWith('o/factory', 100)
      expect(comment.mock.calls.at(-1)?.[2]).toContain('reproduced this again')
      expect(opened).toEqual([])
      const rounds = await getDb().select().from(releaseCheckRound).orderBy(releaseCheckRound.id)
      expect(rounds.at(-1)?.state).toBe('found')
    },
  )

  it('preserves the timeout when a replay finishes after expiry', async () => {
    const { d, answers } = await filed('merge')
    const id = await round('auto', 'v1.1.0')
    const expiredAt = new Date(Date.now() + ROUND_LIMIT_MS + 1000)
    answers.verify = answer('reproduced', actual)
    const agent = d.agent
    d.agent = async (prompt, label) => {
      if (label.startsWith('verify:'))
        expect(await endExpiredRounds(getDb(), 'o/factory', expiredAt)).toEqual([id])
      return agent(prompt, label)
    }
    const result = await runRound(d, id)
    const rounds = await getDb().select().from(releaseCheckRound).orderBy(releaseCheckRound.id)
    expect(rounds.at(-1)).toMatchObject({
      state: 'incomplete',
      endedAt: expiredAt,
      reason: 'The round exceeded its six-hour time limit.',
    })
    expect(result.state).toBe('incomplete')
  })

  it('retries interrupted verification after reproducing an unrelated finding', async () => {
    const { d, answers, passes } = await filed('merge')
    const id = await round('auto', 'v1.1.0')
    answers.explorer = JSON.stringify({ findings: [SEEN] })
    answers.reproduce = JSON.stringify({
      reproduced: true,
      observed: SEEN.actual,
      symptom: 'wrong_state_shown',
      surface: '/release',
    })
    const agent = d.agent
    d.agent = async (prompt, label) => {
      if (label.startsWith('verify:')) throw new Error('interrupted')
      return agent(prompt, label)
    }
    await expect(runRound(d, id)).rejects.toThrow('interrupted')
    expect((await findings()).map((f) => f[2])).toEqual(['filed', 'reproduced'])
    passes.length = 0
    const preflight = vi.fn(d.preflight)
    await runRound({ ...d, agent, preflight }, id, 2)
    expect(preflight).toHaveBeenCalledOnce()
    expect(passes).toEqual([`verify:1:round:${id}`])
    expect((await findings()).map((f) => f[2])).toEqual(['verified', 'filed'])
  })

  it.each(['blocked', 'incomplete'] as const)(
    'settles only ordinary reproductions alongside a pending replay when %s',
    async (state) => {
      const { d, answers, reopen, comment } = await filed('merge')
      const id = await round('auto', 'v1.1.0')
      answers.verify = answer('reproduced', actual)
      reopen.mockRejectedValueOnce(new Error('reopen failed'))
      await expect(runRound(d, id)).rejects.toThrow('reopen failed')
      await reproducedAtExpiry(id, '/release')
      if (state === 'blocked') {
        await blockRound(d, (await roundProgress(d.db, id)).round, {
          step: 'health',
          reason: 'offline',
        })
      } else {
        d.now = () => new Date(Date.now() + ROUND_LIMIT_MS + 1000)
      }
      expect((await runRound(d, id, 2)).state).toBe(state)
      expect((await runRound(d, id, 3)).state).toBe(state)
      expect(reopen).toHaveBeenCalledTimes(1)
      expect(comment).not.toHaveBeenCalled()
      expect((await findings()).map((f) => f[2])).toEqual(['filed', 'reproduced', 'filed'])
    },
  )

  it.each(['issue read', 'filing recovery', 'reopen check', 'comment lookup'])(
    'stops settling a pending replay when the deadline passes during %s',
    async (when) => {
      const { d, answers, reopen, comment } = await filed('merge')
      const id = await round('auto', 'v1.1.0')
      answers.verify = answer('reproduced', actual)
      reopen.mockRejectedValueOnce(new Error('interrupted'))
      await expect(runRound(d, id)).rejects.toThrow('interrupted')
      await reproducedAtExpiry(id, '/release')
      const expire = () => {
        d.now = () => new Date(Date.now() + ROUND_LIMIT_MS + 1000)
      }
      let reads = 0
      d.issueClosed = async (_, number) => {
        if (number === 100) reads++
        if (when === 'issue read' || (when === 'reopen check' && reads === 2)) expire()
        return true
      }
      d.issuesSince = async () => {
        if (when === 'filing recovery') expire()
        return []
      }
      d.findComment = async () => {
        if (when === 'comment lookup') expire()
        return undefined
      }
      expect(await runRound(d, id, 2)).toMatchObject({ state: 'incomplete', filed: 1 })
      const original = when === 'comment lookup' ? 'reopened' : 'filed'
      expect(reopen).toHaveBeenCalledTimes(original === 'reopened' ? 2 : 1)
      expect(comment).not.toHaveBeenCalled()
      expect((await findings()).map((f) => f[2])).toEqual([original, 'reproduced', 'filed'])
    },
  )

  it('leaves a successful replay unverified if its comment lookup crosses the deadline', async () => {
    const { d, comment } = await filed('merge')
    d.findComment = async () => {
      d.now = () => new Date(Date.now() + ROUND_LIMIT_MS + 1000)
      return undefined
    }
    expect((await runRound(d, await round('auto', 'v1.1.0'))).state).toBe('incomplete')
    expect((await findings())[0][2]).toBe('filed')
    expect(comment).not.toHaveBeenCalled()
  })

  it('skips replay when the issue opens during deferred preflight on redelivery', async () => {
    const { d, answers, passes, comment, reopen } = await filed('merge')
    const id = await round('auto', 'v1.1.0')
    for (const journey of JOURNEYS)
      await endJourney(d.db, id, journey.key, { passed: true, observed: 'ok' })
    await reproducedAtExpiry(id, '/release')
    answers.verify = answer('reproduced', actual)
    d.preflight = vi.fn(async () => {
      d.issueClosed = async () => false
      return undefined
    })
    await runRound(d, id, 2)
    expect(d.preflight).toHaveBeenCalledOnce()
    expect(passes).toEqual([])
    expect(reopen).not.toHaveBeenCalled()
    expect(comment).not.toHaveBeenCalled()
    expect((await findings()).map((f) => f[2])).toEqual(['filed', 'filed'])
  })

  it('refuses recovery of a pending recurrence after expiry', async () => {
    const { d, answers, reopen, comment } = await filed('merge')
    const id = await round('auto', 'v1.1.0')
    answers.verify = answer('reproduced', actual)
    reopen.mockRejectedValueOnce(new Error('reopen failed'))
    await expect(runRound(d, id)).rejects.toThrow('reopen failed')
    const expiredAt = new Date(Date.now() + ROUND_LIMIT_MS + 1000)
    expect(await endExpiredRounds(getDb(), 'o/factory', expiredAt)).toEqual([id])
    await expect(runRound(d, id)).rejects.toThrow('already ended as incomplete')
    expect(reopen).toHaveBeenCalledTimes(1)
    expect(comment).not.toHaveBeenCalled()
  })

  it.each(['passed', 'incomplete'])(
    'retries a late recurrence after ordinary settlement as %s',
    async (state) => {
      const { d, answers, passes, reopen, comment } = await filed('merge')
      if (state === 'incomplete') answers['journey:release'] = { ok: false, reason: 'no answer' }
      const id = await round('auto', 'v1.1.0')
      const agent = d.agent
      d.agent = async (prompt, label) => {
        if (!label.startsWith('verify:')) return agent(prompt, label)
        expect((await runRound({ ...d, agent }, id)).state).toBe(state)
        return { ok: true, answer: answer('reproduced', actual) }
      }
      reopen.mockRejectedValueOnce(new Error('reopen failed'))
      await expect(runRound(d, id)).rejects.toThrow('reopen failed')
      passes.length = 0
      expect(await runRound(d, id)).toMatchObject({ state: 'found', duplicate: 1 })
      expect(passes).toEqual([])
      expect(reopen).toHaveBeenCalledTimes(2)
      expect(comment.mock.calls.at(-1)?.[2]).toContain('reproduced this again')
      expect((await findings())[0][2]).toBe('reopened')
    },
  )

  it.each([false, true])(
    'recovers a failed verification comment on redelivery (accepted=%s)',
    async (accepted) => {
      const { d, comment } = await filed('merge')
      const id = await round('auto', 'v1.1.0')
      const posted: string[] = []
      d.findComment = async (_, number, marker) => {
        expect(number).toBe(100)
        const body = posted.find((text) => text.endsWith(marker))
        return body ? { id: '42', body } : undefined
      }
      comment
        .mockImplementationOnce(async (_, _number, body) => {
          if (accepted) posted.push(body)
          throw new Error('comment failed')
        })
        .mockImplementation(async (_, _number, body) => {
          posted.push(body)
        })
      await expect(runRound(d, id)).rejects.toThrow('comment failed')
      expect((await findings())[0][2]).toBe('filed')
      await runRound(d, id)
      expect(posted).toHaveLength(1)
      expect(posted[0]).toContain('repeated the reported steps')
      const [finding] = await getDb().select().from(releaseCheckFinding)
      expect(finding).toMatchObject({ state: 'verified', checkedRoundId: id })
      expect(finding.evidence.filter((item) => item.did === 'Requested suggestions')).toHaveLength(
        1,
      )
    },
  )

  it('skips verification in trial and while the issue is open', async () => {
    const { d, passes, contains, comment } = await filed('merge')
    await runRound(d, await round('trial', 'v1.1.0'))
    d.issueClosed = async () => false
    await runRound(d, await round('auto', 'v1.2.0'))
    expect(contains).not.toHaveBeenCalled()
    expect(passes.some((label) => label.startsWith('verify:'))).toBe(false)
    expect(comment).not.toHaveBeenCalled()
    expect((await findings())[0][2]).toBe('filed')
  })
})

it('resumes interrupted filing without redeploying staging or running another agent', async () => {
  const id = await round()
  const {
    round: d,
    passes,
    opened,
  } = deps({
    'journey:release': JSON.stringify({ passed: false, observed: 'No tag.', findings: [SEEN] }),
    explorer: NOTHING,
    reproduce:
      '{"reproduced":true,"observed":"Same.","symptom":"wrong_state_shown","surface":"/repositories/"}',
  })
  await expect(
    runRound(
      {
        ...d,
        openIssue: async () => {
          throw new Error('interrupted')
        },
      },
      id,
    ),
  ).rejects.toThrow('interrupted')
  const before = [...passes]
  expect(
    await runRound(
      {
        ...d,
        preflight: async () => {
          throw new Error('unexpected preflight')
        },
      },
      id,
    ),
  ).toMatchObject({ state: 'found', filed: 1 })
  expect(passes).toEqual(before)
  expect(opened).toHaveLength(1)
})

async function reproducedAtExpiry(id: number, surface: string, source = 'release') {
  const finding = await reportFinding(getDb(), id, {
    ...SEEN,
    source,
    severity: 'high',
  })
  await recordReproduction(getDb(), finding, {
    reproduced: true,
    symptom: 'wrong_state_shown',
    surface,
  })
}

it('reconciles a lost create after cron expiry without exceeding the quota or restarting exploration', async () => {
  const id = await round()
  const { round: d, passes, opened } = deps({})
  await reproducedAtExpiry(id, '/first')
  let body = ''
  await expect(
    settleRound(
      {
        ...d,
        openIssue: async (repo, issue) => {
          body = issue.body
          await d.openIssue(repo, issue)
          throw new Error('response lost')
        },
      },
      id,
      { explored: false },
    ),
  ).rejects.toThrow('response lost')
  for (let i = 0; i < MAX_ISSUES_PER_ROUND; i++)
    await reproducedAtExpiry(id, '/more-' + i, 'explorer')
  const late = new Date(Date.now() + ROUND_LIMIT_MS + 1000)
  expect(await endExpiredRounds(d.db, 'o/factory', late)).toEqual([id])
  const [ended] = await d.db.select().from(releaseCheckRound)
  await round('auto', 'v1.1.0')
  const result = await runRound(
    {
      ...d,
      now: () => late,
      botUserId: 42,
      issuesSince: async () => [{ number: 100, authorId: 42, body }],
      preflight: async () => {
        throw new Error('unexpected preflight')
      },
    },
    id,
  )
  expect(result).toMatchObject({ state: 'incomplete', filed: MAX_ISSUES_PER_ROUND, held: 1 })
  expect(opened).toHaveLength(MAX_ISSUES_PER_ROUND)
  expect(passes).toEqual([])
  const [first] = await d.db.select().from(releaseCheckFinding).orderBy(releaseCheckFinding.id)
  expect(first).toMatchObject({ state: 'filed', issueNumber: 100 })
  const rounds = await d.db.select().from(releaseCheckRound).orderBy(releaseCheckRound.id)
  expect(rounds[0]).toEqual(ended)
  expect(rounds[1].state).toBe('running')
})

it('retries an unfinished claim after expiry even with browser work left in the round', async () => {
  const id = await round()
  const { round: d, passes, opened } = deps({})
  await reproducedAtExpiry(id, '/first')
  await reportFinding(d.db, id, { ...SEEN, source: 'release', severity: 'high' })
  const late = Date.now() + ROUND_LIMIT_MS + 1000
  await d.db.insert(failureSignature).values({
    repository: 'o/factory',
    signature: 'release-check:release:wrong_state_shown',
    filedAt: new Date(late - 2000),
  })
  let preflights = 0
  d.preflight = async () => {
    preflights++
    return undefined
  }
  d.now = () => new Date(late)
  expect((await runRound(d, id)).state).toBe('running')
  expect((await d.db.select().from(releaseCheckRound))[0].state).toBe('incomplete')
  expect(opened).toEqual([])
  d.now = () => new Date(late + UNFINISHED_CLAIM_MS)
  expect(await runRound(d, id)).toMatchObject({ state: 'incomplete', filed: 1 })
  expect(opened).toHaveLength(1)
  expect(preflights).toBe(0)
  expect(passes).toEqual([])
  expect((await findings()).map((f) => f[2])).toEqual(['filed', 'found'])
})

it('starts no further browser passes when a journey crosses the deadline', async () => {
  const id = await round()
  const { round: d, passes } = deps({ explorer: NOTHING })
  const agent = d.agent
  d.agent = async (...args) => {
    d.now = () => new Date(Date.now() + ROUND_LIMIT_MS + 1000)
    return agent(...args)
  }
  expect((await runRound(d, id)).state).toBe('incomplete')
  expect(passes).toEqual(['journey:release'])
})

it('settles the reproduction that crossed the deadline without starting the next one', async () => {
  const id = await round()
  const {
    round: d,
    passes,
    opened,
  } = deps({
    explorer: NOTHING,
    reproduce:
      '{"reproduced":true,"observed":"Same.","symptom":"wrong_state_shown","surface":"/repositories/"}',
  })
  for (const title of ['First', 'Second'])
    await reportFinding(d.db, id, { ...SEEN, title, source: 'release', severity: 'high' })
  const agent = d.agent
  d.agent = async (prompt, label) => {
    if (label.startsWith('reproduce:')) d.now = () => new Date(Date.now() + ROUND_LIMIT_MS + 1000)
    return agent(prompt, label)
  }
  expect(await runRound(d, id)).toMatchObject({ state: 'incomplete', filed: 1 })
  expect(passes.filter((label) => label.startsWith('reproduce:'))).toEqual(['reproduce:1'])
  expect(opened).toHaveLength(1)
  expect((await findings()).map((f) => f[2])).toEqual(['filed', 'found'])
})

it.each([false, true])(
  'settles reproduced findings when redelivery preflight fails mid-reproduction (filing interrupted: %s)',
  async (interrupt) => {
    const id = await round()
    const { round: d, passes, opened } = deps({})
    for (const journey of JOURNEYS)
      await endJourney(d.db, id, journey.key, { passed: true, observed: 'ok' })
    await reproducedAtExpiry(id, '/first')
    await reportFinding(d.db, id, { ...SEEN, source: 'release', severity: 'high' })
    let checks = 0
    d.preflight = async () => {
      checks++
      throw new Error('staging unavailable')
    }
    if (interrupt) {
      const open = d.openIssue
      d.openIssue = async (repo, issue) => {
        if (issue.labels?.includes('bug')) throw new Error('interrupted')
        return open(repo, issue)
      }
      await expect(runRound(d, id)).rejects.toThrow('interrupted')
      d.openIssue = open
    }
    expect((await runRound(d, id)).state).toBe('blocked')
    expect((await findings()).map((f) => f[2])).toEqual(['filed', 'found'])
    expect((await d.db.select().from(releaseCheckRound))[0]).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('staging unavailable'),
    })
    expect(opened).toContain('release: The tag is missing')
    expect(checks).toBe(1)
    expect(passes).toEqual([])
  },
)

it('settles a reproduction recorded during the failing preflight of another delivery', async () => {
  const id = await round()
  const { round: d, passes } = deps({})
  const finding = await reportFinding(d.db, id, { ...SEEN, source: 'release', severity: 'high' })
  d.preflight = async () => {
    await recordReproduction(d.db, finding, {
      reproduced: true,
      symptom: 'wrong_state_shown',
      surface: '/first',
    })
    return { step: 'health', reason: 'offline' }
  }
  expect((await runRound(d, id)).state).toBe('blocked')
  expect((await findings())[0][2]).toBe('filed')
  expect(passes).toEqual([])
})

it.each([
  ['found', 1],
  ['passed', 1],
  ['found', 2],
  ['passed', 2],
] as const)(
  'settles a late reproduction after a competing delivery ended the round as %s (attempt %i)',
  async (state, attempt) => {
    const id = await round()
    const { round: d, passes, opened } = deps({})
    await d.db.update(releaseCheckRound).set({ state, endedAt: new Date() })
    await reproducedAtExpiry(id, '/late')
    expect(await runRound(d, id, attempt)).toMatchObject({ state, filed: 1 })
    expect(await runRound(d, id, 3)).toEqual({ state, filed: 1, held: 0, duplicate: 0 })
    expect(opened).toHaveLength(1)
    expect(passes).toEqual([])
  },
)

it.each(['passed', 'found', 'blocked', 'incomplete'] as const)(
  'acknowledges a settled %s round on redelivery without more agent or GitHub work',
  async (state) => {
    const id = await round()
    const { round: d, passes, opened } = deps({})
    await d.db.update(releaseCheckRound).set({ state, endedAt: new Date() })
    const unexpected = async () => {
      throw new Error('unexpected external work')
    }
    d.preflight = unexpected
    d.issuesSince = unexpected
    d.issueClosed = unexpected
    expect(await runRound(d, id, 2)).toEqual({ state, filed: 0, held: 0, duplicate: 0 })
    expect(passes).toEqual([])
    expect(opened).toEqual([])
  },
)
