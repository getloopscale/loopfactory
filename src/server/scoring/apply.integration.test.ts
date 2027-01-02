import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { FakeGithub } from '../../test/fake-github'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentEvent,
  agentRun,
  improvementProposal,
  ingress,
  review,
  scorerBackfill,
  scorerCalibration,
  scorerCalibrationLabel,
  scorerCalibrationResult,
  scorerVerdict,
  stageEvent,
  task,
} from '../db/schema'
import type { NewIssue } from '../github/issues-api'
import { judgeEvaluatorName } from '../trace/evaluators'
import { verdictSpanIdOf } from '../trace/verdict'
import { calibrationPayloadOf } from '../trace/verdict-store'
import { openScorerDraft } from '../panel/scorer-pull-request'

import { scorePasses, type ScoringDeps } from './apply'
import { confirmBackfill, previewBackfill } from './backfill'
import { evidenceOf, latestCalibrations, requestCalibration, saveLabel } from './calibration-store'
import { CALIBRATION_MIN_LABELS } from './calibration'
import { BACKFILL_FIRST, FAILURES_DUE, JUDGE_WINDOW_MS, PER_PASS } from './decide'
import { DECISIONS_JUDGE_MODEL, DECISIONS_USD_PER_INPUT_TOKEN, decisionsJudge } from './decisions'
import { instructionsFingerprint } from './judge'
import { SCORER_FILES } from './scorer-draft'
import { HISTORY_JUDGE, SCORER_KEYS, scorerOf, type ScorerKey } from './scorers'
import { modelOf, rateOf } from './settings'
import { readSettings, saveSettings } from './settings-store'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  seq = 0
  await getPool().query(
    'truncate table setting, trace_sent, scorer_calibration_result, scorer_calibration, scorer_calibration_label, scorer_backfill, improvement_proposal, scorer_verdict, failure_signature, agent_event, agent_run, review, stage_event, task, ingress restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

let seq = 0
const NOW = new Date('2026-11-30T12:00:00Z')
const HOUR = 60 * 60_000
const FACTORY = 'getloopscale/loopfactory'

/** A task, unfinished unless told otherwise, so only a test of a scorer of a task (#1236) gets one judged whole. */
async function aTask(
  issueNumber: number,
  repository = FACTORY,
  stage: (typeof task.$inferInsert)['stage'] = 'build',
) {
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: `d-${repository}-${issueNumber}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [row] = await getDb()
    .insert(task)
    .values({ ingressId: i!.id, repository, issueNumber, issueTitle: 't', stage })
    .returning({ id: task.id })
  return row!.id
}

/** A finished pass with two steps, an hour old unless told otherwise. */
async function aPass(
  taskId: number,
  over: Partial<typeof agentRun.$inferInsert> = {},
  steps = true,
) {
  const from = ++seq
  const to = ++seq
  const role = (over.role ?? 'builder') as 'builder' | 'reviewer' | 'merger'
  if (steps) {
    await getDb()
      .insert(agentEvent)
      .values([
        { taskId, role, attempt: 1, seq: from, kind: 'message', content: 'starting' },
        { taskId, role, attempt: 1, seq: to, kind: 'message', content: 'done' },
      ])
  }
  const [run] = await getDb()
    .insert(agentRun)
    .values({
      taskId,
      role,
      harness: 'claude-code',
      attempt: 1,
      durationMs: 1000,
      ok: true,
      eventFrom: from,
      eventTo: to,
      at: new Date(NOW.getTime() - HOUR),
      ...over,
    })
    .returning({ id: agentRun.id })
  return run!.id
}

class Fake {
  asked: { scorer: ScorerKey; message: string }[] = []
  opened: { repository: string; issue: NewIssue }[] = []
  labels: string[] = []
  issueReads = 0
  state: 'open' | 'closed' = 'open'
  at = NOW
  answer: (scorer: ScorerKey) => string = () => '{"label":"efficient","reason":"fine"}'
  failIssue = false
  failOpen = false
  /** Each comparison a judge's evidence read (#2041). */
  changeReads: [string, string, string][] = []
  readChange: ScoringDeps['readChange'] = async (repository, from, sha) => {
    this.changeReads.push([repository, from, sha])
    return {
      files: [{ path: 'src/a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }],
      truncated: false,
    }
  }
  deps(): ScoringDeps {
    return {
      db: getDb(),
      now: () => this.at,
      rate: () => 100,
      modelOf: () => 'judge-model',
      repository: FACTORY,
      judge: (scorer) => async (message) => {
        this.asked.push({ scorer, message })
        return { response: this.answer(scorer), cost: 0.01 }
      },
      readChange: (...args) => this.readChange!(...args),
      readIssue: async () => {
        this.issueReads++
        if (this.failIssue) throw new Error('GitHub is down')
        return { title: 'The title', body: 'The body' }
      },
      issueState: async () => this.state,
      ensureLabels: async (_r, labels) => void this.labels.push(...labels.map((l) => l.name)),
      openIssue: async (r, issue) => {
        if (this.failOpen) throw new Error('403 from GitHub')
        this.opened.push({ repository: r, issue })
        return { number: 70 + this.opened.length, url: 'u' }
      },
    }
  }
}

const verdicts = () => getDb().select().from(scorerVerdict).orderBy(scorerVerdict.id)
const proposals = () => getDb().select().from(improvementProposal).orderBy(improvementProposal.id)

const failing = (scorer: ScorerKey) =>
  scorer === 'efficiency'
    ? '{"label":"significant_waste","reason":"Read a.ts five times [1].","cause":"No rule."}'
    : '{"label":"fully_compliant","reason":"did it"}'

describe('scorePasses', () => {
  it('does nothing when it is off', async () => {
    await aPass(await aTask(1))
    const fake = new Fake()
    expect(await scorePasses(fake.deps(), 'off')).toEqual({
      judged: 0,
      failed: 0,
      invalid: 0,
      retry: 0,
      proposed: 0,
      calibrated: 0,
    })
    expect(fake.asked).toEqual([])
    expect(await verdicts()).toEqual([])
  })

  it('asks each scorer of the role once, with the issue only where it is needed, and records the verdicts', async () => {
    const taskId = await aTask(1)
    const runId = await aPass(taskId)
    const fake = new Fake()
    fake.answer = failing
    const result = await scorePasses(fake.deps(), 'trial')
    expect(result).toMatchObject({ judged: 2, failed: 1, invalid: 0, retry: 0 })
    expect(fake.asked.map((a) => a.scorer)).toEqual(['efficiency', 'task_compliance'])
    expect(fake.asked[0]!.message).not.toContain('<issue>')
    expect(fake.asked[1]!.message).toContain('<issue>\nThe title\n\nThe body\n</issue>')
    expect(fake.asked[0]!.message).toContain('[1] message: starting\n[2] message: done')
    expect(await verdicts()).toMatchObject([
      {
        runId,
        taskId,
        scorer: 'efficiency',
        role: 'builder',
        outcome: 'judged',
        label: 'significant_waste',
        score: 0.25,
        judged: true,
        failed: true,
        cause: 'No rule.',
        judgeModel: 'judge-model',
        fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
        proposalId: null,
      },
      { scorer: 'task_compliance', label: 'fully_compliant', failed: false },
    ])
    // A second pass asks nothing again.
    await scorePasses(fake.deps(), 'trial')
    expect(fake.asked).toHaveLength(2)
  })

  it('judges only settled passes of a task inside the window, never an answer to the owner or a quota stop', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { at: new Date(NOW.getTime() - 10 * 60_000) })
    await aPass(taskId, { at: new Date(NOW.getTime() - 8 * 24 * HOUR) })
    await aPass(taskId, { conversation: true })
    await aPass(taskId, { quota: true })
    await aPass(taskId, { role: 'planner' })
    await aPass(taskId, { role: 'security' })
    // No scorer judges a reviewer since verbosity was retired (#1947).
    await aPass(taskId, { role: 'reviewer' })
    const merger = await aPass(taskId, { role: 'merger' })
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    expect(await verdicts()).toMatchObject([{ runId: merger, scorer: 'efficiency' }])
  })

  it('records an answer that does not read as an error that counts nowhere, and does not ask again', async () => {
    await aPass(await aTask(1), { role: 'merger' })
    const fake = new Fake()
    fake.answer = () => 'It looked fine to me.'
    expect(await scorePasses(fake.deps(), 'trial')).toMatchObject({ judged: 0, invalid: 1 })
    expect(await verdicts()).toMatchObject([
      { outcome: 'error', label: null, judged: false, failed: false, costUsd: 0.01 },
    ])
    await scorePasses(fake.deps(), 'trial')
    expect(fake.asked).toHaveLength(1)
  })

  it('counts a label that says the judge could not tell as neither a pass nor a failure', async () => {
    await aPass(await aTask(1), { role: 'merger' })
    const fake = new Fake()
    fake.answer = () => '{"label":"insufficient_evidence","reason":"two steps only"}'
    expect(await scorePasses(fake.deps(), 'trial')).toMatchObject({ judged: 1, failed: 0 })
    expect(await verdicts()).toMatchObject([{ outcome: 'judged', judged: false, failed: false }])
  })

  it('records a pass that kept no steps once, without asking a judge', async () => {
    const runId = await aPass(await aTask(1), { role: 'merger' }, false)
    const fake = new Fake()
    expect(await scorePasses(fake.deps(), 'trial')).toMatchObject({ invalid: 1 })
    expect(fake.asked).toEqual([])
    expect(await verdicts()).toMatchObject([
      { runId, outcome: 'error', reason: 'the pass kept no steps to read', costUsd: null },
    ])
  })

  it('records nothing when the issue cannot be read or the judge throws, so the next pass asks again', async () => {
    await aPass(await aTask(1))
    const fake = new Fake()
    fake.answer = failing
    fake.failIssue = true
    expect(await scorePasses(fake.deps(), 'trial')).toMatchObject({ judged: 1, retry: 1 })
    expect((await verdicts()).map((v) => v.scorer)).toEqual(['efficiency'])
    fake.failIssue = false
    expect(await scorePasses(fake.deps(), 'trial')).toMatchObject({ judged: 1, retry: 0 })
    expect((await verdicts()).map((v) => v.scorer)).toContain('task_compliance')
  })

  it('asks a repository whose issue could not be read once a pass', async () => {
    const refused = await aTask(1)
    await aPass(refused)
    await aPass(refused)
    await aPass(await aTask(2, 'o/other'))
    const fake = new Fake()
    fake.answer = failing
    fake.failIssue = true
    expect(await scorePasses(fake.deps(), 'trial')).toMatchObject({ judged: 3, retry: 3 })
    // One read for each repository, not one for each pass.
    expect(fake.issueReads).toBe(2)
  })

  it('still judges a full pass of verdicts when a repository refuses its issues', async () => {
    const taskId = await aTask(1)
    for (let i = 0; i < 12; i++) await aPass(taskId)
    const fake = new Fake()
    fake.answer = failing
    fake.failIssue = true
    // Twelve passes, one scorer each that needs no issue: the ten verdicts of a pass are all recorded.
    expect(await scorePasses(fake.deps(), 'trial')).toMatchObject({ judged: 10 })
    expect(fake.issueReads).toBe(1)
  })

  it('stops a pass after as many judge failures as it would record verdicts', async () => {
    const taskId = await aTask(1)
    for (let i = 0; i < 30; i++) await aPass(taskId, { role: 'merger' })
    const fake = new Fake()
    fake.answer = () => {
      throw new Error('the provider is down')
    }
    expect(await scorePasses(fake.deps(), 'trial')).toMatchObject({ judged: 0, retry: 10 })
    expect(fake.asked).toHaveLength(10)
  })

  it('samples at the rate it is given', async () => {
    const taskId = await aTask(1)
    for (let i = 0; i < 5; i++) await aPass(taskId, { role: 'merger' })
    const fake = new Fake()
    await scorePasses({ ...fake.deps(), rate: () => 0 }, 'trial')
    expect(fake.asked).toEqual([])
  })
})

/**
 * Failed efficiency verdicts of the merger, as passes judged before, by the fake's judge as it is now unless
 * `judge` names another model or other instructions.
 */
async function failures(
  n: number,
  repository = FACTORY,
  at = new Date(NOW.getTime() - HOUR),
  judge: { judgeModel: string; fingerprint: string | null } = {
    judgeModel: 'judge-model',
    fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
  },
) {
  const taskId = await aTask(100 + Math.floor(Math.random() * 1e6), repository)
  for (let i = 0; i < n; i++) {
    const runId = await aPass(taskId, { role: 'merger' })
    await getDb()
      .insert(scorerVerdict)
      .values({
        runId,
        taskId,
        scorer: 'efficiency',
        role: 'merger',
        outcome: 'judged',
        label: 'severely_wasteful',
        score: 0,
        judged: true,
        failed: true,
        reason: `looped ${i}`,
        cause: 'no stop rule',
        ...judge,
        createdAt: at,
      })
  }
}

/** Nothing left to judge, so a pass only proposes. */
const quiet = (fake: Fake): ScoringDeps => ({ ...fake.deps(), rate: () => 0 })

/**
 * A completed calibration of a scorer for the fake's judge (#1235): a person failed one pass and the judge failed it
 * too, unless `judgeLabel` says otherwise.
 */
async function calibrate(scorer: ScorerKey, judgeLabel = 'severely_wasteful') {
  const [run] = await getDb()
    .insert(scorerCalibration)
    .values({
      scorer,
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint(scorer, 'judge-model'),
      requestedBy: 'owner',
      doneAt: NOW,
    })
    .returning({ id: scorerCalibration.id })
  const passId = await aPass(await aTask(9_999), { role: 'merger' })
  await getDb().insert(scorerCalibrationResult).values({
    calibrationId: run!.id,
    runId: passId,
    role: 'merger',
    humanLabel: 'severely_wasteful',
    outcome: 'judged',
    judgeLabel,
    judgedAt: NOW,
  })
}

describe('scorePasses, proposing', () => {
  beforeEach(() => calibrate('efficiency'))

  it('proposes nothing for fewer failures than are due', async () => {
    await failures(FAILURES_DUE - 1)
    const fake = new Fake()
    expect(await scorePasses(quiet(fake), 'auto')).toMatchObject({ proposed: 0 })
    expect(await proposals()).toEqual([])
    expect(fake.opened).toEqual([])
  })

  it('in trial records what it would file once, files nothing and leaves the verdicts uncovered', async () => {
    await failures(FAILURES_DUE)
    const fake = new Fake()
    expect(await scorePasses(quiet(fake), 'trial')).toMatchObject({ proposed: 1 })
    await scorePasses(quiet(fake), 'trial')
    expect(fake.opened).toEqual([])
    const all = await proposals()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({
      scorer: 'efficiency',
      role: 'merger',
      mode: 'trial',
      outcome: 'proposed',
      signature: 'self-improve:efficiency:merger:1',
      issueNumber: null,
      passRate: 0,
    })
    expect(all[0]!.reason).toBe(
      'would file: Self-improvement: efficiency of the merger (10 failed verdicts)',
    )
    expect(all[0]!.verdictIds).toHaveLength(FAILURES_DUE)
    expect((await verdicts()).every((v) => v.proposalId === null)).toBe(true)
  })

  it('in auto files one issue on the factory repository, covers its verdicts and waits while it is open', async () => {
    await failures(FAILURES_DUE)
    const fake = new Fake()
    expect(await scorePasses(quiet(fake), 'auto')).toMatchObject({ proposed: 1 })
    expect(fake.opened).toHaveLength(1)
    expect(fake.opened[0]!.repository).toBe(FACTORY)
    expect(fake.opened[0]!.issue.labels).toEqual(['factory', 'self-improvement', 'priority:4'])
    expect(fake.opened[0]!.issue.body).toContain(
      '| `severely_wasteful` | looped 0 | no stop rule |',
    )
    expect(fake.labels).toEqual(['factory', 'self-improvement', 'priority:4'])
    const [proposal] = await proposals()
    expect(proposal).toMatchObject({ mode: 'auto', outcome: 'proposed', issueNumber: 71 })
    expect((await verdicts()).every((v) => v.proposalId === proposal!.id)).toBe(true)
    // New failures while the issue is open wait for it.
    await failures(FAILURES_DUE)
    await scorePasses(quiet(fake), 'auto')
    expect(fake.opened).toHaveLength(1)
    // Once it closed, they are proposed.
    fake.state = 'closed'
    await scorePasses(quiet(fake), 'auto')
    expect(fake.opened).toHaveLength(2)
    expect((await verdicts()).every((v) => v.proposalId !== null)).toBe(true)
  })

  it('records an issue that could not be opened as an error, and files it on a later pass', async () => {
    await failures(FAILURES_DUE)
    const fake = new Fake()
    fake.failOpen = true
    expect(await scorePasses(quiet(fake), 'auto')).toMatchObject({ proposed: 0 })
    expect(await proposals()).toMatchObject([{ outcome: 'error', issueNumber: null }])
    expect((await proposals())[0]!.reason).toContain('403')
    expect((await verdicts()).every((v) => v.proposalId === null)).toBe(true)
    fake.failOpen = false
    expect(await scorePasses(quiet(fake), 'auto')).toMatchObject({ proposed: 1 })
    expect(fake.opened).toHaveLength(1)
  })

  it('keeps what the judge wrote about another repository out of the issue', async () => {
    await failures(FAILURES_DUE, 'o/private')
    const fake = new Fake()
    await scorePasses(quiet(fake), 'auto')
    const body = fake.opened[0]!.issue.body
    expect(body).not.toContain('looped')
    expect(body).not.toContain('o/private')
    expect(body).toContain('kept in the panel')
  })

  it('leaves out a failure older than the window', async () => {
    await failures(FAILURES_DUE, FACTORY, new Date(NOW.getTime() - 31 * 24 * HOUR))
    const fake = new Fake()
    expect(await scorePasses(quiet(fake), 'auto')).toMatchObject({ proposed: 0 })
  })
})

describe('scorePasses, a judge that is not calibrated (#1235)', () => {
  it('in auto records what it would file, files nothing and leaves the verdicts uncovered', async () => {
    await failures(FAILURES_DUE)
    const fake = new Fake()
    expect(await scorePasses(quiet(fake), 'auto')).toMatchObject({ proposed: 1 })
    expect(fake.opened).toEqual([])
    const [proposal] = await proposals()
    expect(proposal).toMatchObject({ mode: 'trial', outcome: 'proposed', issueNumber: null })
    expect(proposal!.reason).toMatch(/^not failed by a calibrated judge, would file: /)
    expect((await verdicts()).every((v) => v.proposalId === null)).toBe(true)
  })

  it('files nothing for a judge whose last run passed more failed passes than the threshold allows', async () => {
    await calibrate('efficiency', 'efficient')
    await failures(FAILURES_DUE)
    const fake = new Fake()
    await scorePasses(quiet(fake), 'auto')
    expect(fake.opened).toEqual([])
    // The owner may allow every false pass, and the issue is filed.
    await getDb().delete(improvementProposal)
    await scorePasses({ ...quiet(fake), falsePassMax: 1 }, 'auto')
    expect(fake.opened).toHaveLength(1)
  })

  it('files nothing for a judge that could not tell, even at a threshold of zero', async () => {
    // The person failed the pass, and the judge abstained: no false pass, and no judgement either.
    await calibrate('efficiency', 'insufficient_evidence')
    await failures(FAILURES_DUE)
    const fake = new Fake()
    await scorePasses({ ...quiet(fake), falsePassMax: 0 }, 'auto')
    expect(fake.opened).toEqual([])
    expect((await proposals())[0]).toMatchObject({ mode: 'trial' })
  })

  it('files nothing for failures of an earlier judge, once the judge it has now is calibrated', async () => {
    // An uncalibrated model failed these, then the owner moved to another model and calibrated that one.
    await failures(FAILURES_DUE, FACTORY, new Date(NOW.getTime() - HOUR), {
      judgeModel: 'old-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
    })
    await failures(FAILURES_DUE, FACTORY, new Date(NOW.getTime() - HOUR), {
      judgeModel: 'judge-model',
      fingerprint: 'earlier-instructions',
    })
    await failures(FAILURES_DUE, FACTORY, new Date(NOW.getTime() - HOUR), {
      judgeModel: 'judge-model',
      fingerprint: null,
    })
    await calibrate('efficiency')
    const fake = new Fake()
    await scorePasses(quiet(fake), 'auto')
    expect(fake.opened).toEqual([])
    // A failure of the calibrated judge files, and lists only failures of that judge.
    await failures(FAILURES_DUE)
    await scorePasses(quiet(fake), 'auto')
    expect(fake.opened).toHaveLength(1)
    const filed = (await proposals()).find((p) => p.mode === 'auto')!
    const listed = (await verdicts()).filter((v) => filed.verdictIds.includes(v.id))
    expect(listed).toHaveLength(FAILURES_DUE)
    expect(
      listed.every(
        (v) =>
          v.judgeModel === 'judge-model' &&
          v.fingerprint === instructionsFingerprint('efficiency', 'judge-model'),
      ),
    ).toBe(true)
  })

  it('files nothing once the judge changed model since its calibration', async () => {
    await calibrate('efficiency')
    await failures(FAILURES_DUE)
    const fake = new Fake()
    await scorePasses({ ...quiet(fake), modelOf: () => 'another-model' }, 'auto')
    expect(fake.opened).toEqual([])
  })
})

describe('scorePasses, calibration runs (#1235)', () => {
  /** Two passes a person labelled: one failed, one passed. */
  async function labelled() {
    const taskId = await aTask(1)
    const bad = await aPass(taskId)
    const good = await aPass(taskId)
    await saveLabel(getDb(), {
      runId: bad,
      scorer: 'efficiency',
      label: 'severely_wasteful',
      by: 'owner',
    })
    await saveLabel(getDb(), { runId: good, scorer: 'efficiency', label: 'efficient', by: 'owner' })
    return { bad, good }
  }
  const results = () =>
    getDb().select().from(scorerCalibrationResult).orderBy(scorerCalibrationResult.id)
  const runs = () => getDb().select().from(scorerCalibration).orderBy(scorerCalibration.id)

  it('judges the labelled set with the production judge and reports the false passes', async () => {
    await labelled()
    await requestCalibration(getDb(), {
      scorer: 'efficiency',
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      by: 'owner',
    })
    const fake = new Fake()
    expect(await scorePasses(quiet(fake), 'trial')).toMatchObject({ calibrated: 2, judged: 0 })
    expect(fake.asked.map((a) => a.scorer)).toEqual(['efficiency', 'efficiency'])
    expect(fake.asked[0]!.message).toContain('[1] message: starting')
    expect(await results()).toMatchObject([
      { humanLabel: 'severely_wasteful', outcome: 'judged', judgeLabel: 'efficient' },
      { humanLabel: 'efficient', outcome: 'judged', judgeLabel: 'efficient' },
    ])
    // Calibration answers are not production verdicts.
    expect(await verdicts()).toEqual([])
    const [run] = await runs()
    expect(run!.doneAt).toEqual(NOW)
    const latest = (await latestCalibrations(getDb())).get('efficiency')!
    expect(latest.agreement).toMatchObject({ humanFailed: 1, falsePasses: 1, falsePassRate: 1 })
    // Nothing is asked again.
    await scorePasses(quiet(fake), 'trial')
    expect(fake.asked).toHaveLength(2)
  })

  it('records an answer that does not read as an error, and leaves an entry whose judge threw for later', async () => {
    await labelled()
    await requestCalibration(getDb(), {
      scorer: 'efficiency',
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      by: 'owner',
    })
    const fake = new Fake()
    let calls = 0
    const deps: ScoringDeps = {
      ...quiet(fake),
      judge: () => async () => {
        calls++
        if (calls === 1) return { response: 'no json', cost: 0.01 }
        throw new Error('provider down')
      },
    }
    await scorePasses(deps, 'trial')
    expect(await results()).toMatchObject([{ outcome: 'error' }, { outcome: null }])
    expect((await runs())[0]!.doneAt).toBeNull()
    await scorePasses(quiet(fake), 'trial')
    expect((await runs())[0]!.doneAt).toEqual(NOW)
  })

  it('judges the set again once the model of the judge changed', async () => {
    await labelled()
    await requestCalibration(getDb(), {
      scorer: 'efficiency',
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      by: 'owner',
    })
    const fake = new Fake()
    await scorePasses(quiet(fake), 'trial')
    const moved = { ...quiet(fake), modelOf: () => 'another-model' }
    await scorePasses(moved, 'trial')
    expect((await runs()).map((r) => [r.judgeModel, r.requestedBy])).toEqual([
      ['judge-model', 'owner'],
      ['another-model', 'stale'],
    ])
    await scorePasses(moved, 'trial')
    expect((await runs())[1]!.doneAt).toEqual(NOW)
    expect(fake.asked).toHaveLength(4)
  })

  it('closes a waiting run whose judge changed before it was judged', async () => {
    await labelled()
    await requestCalibration(getDb(), {
      scorer: 'efficiency',
      judgeModel: 'old-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      by: 'owner',
    })
    const fake = new Fake()
    await scorePasses(quiet(fake), 'trial')
    const all = await runs()
    expect(all[0]!.doneAt).toEqual(NOW)
    expect(all[1]).toMatchObject({ judgeModel: 'judge-model', requestedBy: 'stale', doneAt: null })
    expect(fake.asked).toEqual([])
  })

  it('judges nothing while the mode is off', async () => {
    await labelled()
    await requestCalibration(getDb(), {
      scorer: 'efficiency',
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      by: 'owner',
    })
    const fake = new Fake()
    await scorePasses(quiet(fake), 'off')
    expect(fake.asked).toEqual([])
  })
  /** A trace base, and an enqueue that keeps what it was asked to queue. */
  const traced = (fake: Fake, queued: { runId: number; resultId: number }[]): ScoringDeps => ({
    ...quiet(fake),
    traceEnv: { FACTORY_TRACE_BASE_URL: 'https://looptrace.factory.example.com/v1/lens' },
    enqueueCalibration: async (_client, runId, resultId) => void queued.push({ runId, resultId }),
  })
  const efficiencyRun = () =>
    requestCalibration(getDb(), {
      scorer: 'efficiency',
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      by: 'owner',
    })

  it("sends each judgement to LoopTrace as a verdict span of the run's judge, with its probability (#1838)", async () => {
    const { bad, good } = await labelled()
    await efficiencyRun()
    const fake = new Fake()
    const queued: { runId: number; resultId: number }[] = []
    await scorePasses(traced(fake, queued), 'trial')
    const rows = await results()
    expect(queued).toEqual([
      { runId: bad, resultId: rows[0]!.id },
      { runId: good, resultId: rows[1]!.id },
    ])
    // A text judge gives no probability.
    expect(rows.map((r) => r.passProbability)).toEqual([null, null])
    const payload = await calibrationPayloadOf(getDb(), rows[0]!.id)
    const evaluator = judgeEvaluatorName('efficiency', {
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
    })
    const span = payload!.resourceSpans[0]!.scopeSpans[0]!.spans[0]!
    expect(span.spanId).toBe(verdictSpanIdOf(bad, evaluator))
    expect(span.attributes).toContainEqual({
      key: `eval.${evaluator}.label`,
      value: { stringValue: 'efficient' },
    })
    // Still no production verdict.
    expect(await verdicts()).toEqual([])
  })

  it('does not send a calibration judgement the evaluator already has a verdict span for (#1838)', async () => {
    const { bad, good } = await labelled()
    const [pass] = await getDb().select().from(agentRun).where(eq(agentRun.id, bad))
    // The same judge already gave a verdict on the failed pass.
    await getDb()
      .insert(scorerVerdict)
      .values({
        runId: bad,
        taskId: pass!.taskId!,
        scorer: 'efficiency',
        role: 'builder',
        outcome: 'judged',
        label: 'efficient',
        score: 1,
        judged: true,
        failed: false,
        reason: 'fine',
        judgeModel: 'judge-model',
        fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      })
    await efficiencyRun()
    const fake = new Fake()
    const queued: { runId: number; resultId: number }[] = []
    await scorePasses(traced(fake, queued), 'trial')
    expect(queued.map((q) => q.runId)).toEqual([good])
    // A second run of the same judge over the same passes queues nothing again.
    await efficiencyRun()
    await scorePasses(traced(fake, queued), 'trial')
    expect(fake.asked).toHaveLength(4)
    expect(queued.map((q) => q.runId)).toEqual([good])
  })

  it('queues nothing with no trace base, or for an answer that does not read (#1838)', async () => {
    await labelled()
    await efficiencyRun()
    const fake = new Fake()
    fake.answer = () => 'no json'
    const queued: { runId: number; resultId: number }[] = []
    await scorePasses(traced(fake, queued), 'trial')
    expect(await results()).toMatchObject([{ outcome: 'error' }, { outcome: 'error' }])
    await efficiencyRun()
    fake.answer = () => '{"label":"efficient","reason":"fine"}'
    await scorePasses(
      {
        ...quiet(fake),
        traceEnv: {},
        enqueueCalibration: async () => void queued.push({ runId: 0, resultId: 0 }),
      },
      'trial',
    )
    expect((await results()).slice(2)).toMatchObject([{ outcome: 'judged' }, { outcome: 'judged' }])
    expect(queued).toEqual([])
  })
})

describe('scorePasses, a judge calibrated on outcome labels (#1659)', () => {
  const COMPLIANT = '{"label":"fully_compliant","reason":"did it"}'
  const MISSED = 'missed the acceptance'

  /**
   * Passes no person labelled, whose outcome says how they went: released tasks approved in their first round, and
   * one task sent back for missing acceptance, whose pass says so in its steps.
   */
  async function outcomes() {
    const released: number[] = []
    for (let i = 1; i < CALIBRATION_MIN_LABELS; i++) {
      const taskId = await aTask(i, FACTORY, 'released')
      await getDb().insert(review).values({
        taskId,
        round: 1,
        sha: 'abc',
        reviewer: 'reviewer',
        verdict: 'approve',
        summary: 'ok',
        findings: [],
      })
      released.push(await aPass(taskId))
    }
    const sent = await aTask(500, FACTORY, 'done')
    const from = ++seq
    await getDb().insert(agentEvent).values({
      taskId: sent,
      role: 'builder',
      attempt: 1,
      seq: from,
      kind: 'message',
      content: MISSED,
    })
    const sentBack = await aPass(sent, { eventFrom: from, eventTo: from }, false)
    await getDb()
      .insert(stageEvent)
      .values({
        taskId: sent,
        stage: 'intake',
        detail: { decision: 'request_changes', note: 'the acceptance is not met' },
        at: new Date(NOW.getTime() - HOUR / 2),
      })
    return { released, sentBack }
  }

  /** Failed task-compliance verdicts of the judge as it is now, due for a proposal. */
  async function complianceFailures(n: number) {
    const taskId = await aTask(9_000)
    for (let i = 0; i < n; i++) {
      const runId = await aPass(taskId)
      await getDb()
        .insert(scorerVerdict)
        .values({
          runId,
          taskId,
          scorer: 'task_compliance',
          role: 'builder',
          outcome: 'judged',
          label: 'non_compliant',
          score: 0,
          judged: true,
          failed: true,
          reason: `missed ${i}`,
          judgeModel: 'judge-model',
          fingerprint: instructionsFingerprint('task_compliance', 'judge-model'),
          createdAt: new Date(NOW.getTime() - HOUR),
        })
    }
  }

  /** A judge that fails the pass whose steps say it missed the acceptance, unless it passes everything. */
  const judging = (fake: Fake, passesAll: boolean): ScoringDeps => ({
    ...quiet(fake),
    judge: (scorer) => async (message) => {
      fake.asked.push({ scorer, message })
      const fails = !passesAll && message.includes(MISSED)
      return {
        response: fails
          ? '{"label":"non_compliant","reason":"missed it","cause":"No check of the acceptance."}'
          : COMPLIANT,
        cost: 0.01,
      }
    },
  })

  it('queues a run on its own, counts the agreements with no person, and files in auto under the threshold', async () => {
    const { sentBack } = await outcomes()
    await complianceFailures(FAILURES_DUE)
    const fake = new Fake()
    // The first pass labels the outcomes and queues the run; the second judges it and files.
    await scorePasses(judging(fake, false), 'auto')
    expect(await getDb().select().from(scorerCalibrationLabel)).toHaveLength(CALIBRATION_MIN_LABELS)
    expect(
      (await getDb().select().from(scorerCalibrationLabel)).every((l) => l.source === 'outcome'),
    ).toBe(true)
    expect(fake.opened).toEqual([])
    await scorePasses(judging(fake, false), 'auto')
    const latest = (await latestCalibrations(getDb())).get('task_compliance')!
    expect(latest.agreement).toMatchObject({
      entries: CALIBRATION_MIN_LABELS,
      exact: CALIBRATION_MIN_LABELS,
      humanFailed: 1,
      falsePasses: 0,
      falsePassRate: 0,
    })
    const [entry] = await getDb()
      .select()
      .from(scorerCalibrationResult)
      .where(eq(scorerCalibrationResult.runId, sentBack))
    expect(entry).toMatchObject({ humanLabel: 'non_compliant', judgeLabel: 'non_compliant' })
    expect(fake.opened).toHaveLength(1)
    expect(fake.opened[0]!.issue.title).toContain('ompliance')
  })

  it('files nothing for a judge that passed the pass sent back for missing acceptance', async () => {
    await outcomes()
    await complianceFailures(FAILURES_DUE)
    const fake = new Fake()
    await scorePasses(judging(fake, true), 'auto')
    await scorePasses(judging(fake, true), 'auto')
    const latest = (await latestCalibrations(getDb())).get('task_compliance')!
    expect(latest.agreement).toMatchObject({ humanFailed: 1, falsePasses: 1, falsePassRate: 1 })
    expect(fake.opened).toEqual([])
    expect((await proposals())[0]).toMatchObject({ scorer: 'task_compliance', mode: 'trial' })
  })

  it('never gives rework or verbosity an outcome label or a calibration run (#1947)', async () => {
    await outcomes()
    const fake = new Fake()
    await scorePasses(judging(fake, false), 'auto')
    await scorePasses(judging(fake, false), 'auto')
    const labels = await getDb().select().from(scorerCalibrationLabel)
    expect(labels.some((l) => l.scorer === 'verbosity' || l.scorer === 'rework')).toBe(false)
    const runs = await getDb().select().from(scorerCalibration)
    expect(runs.some((r) => r.scorer === 'verbosity' || r.scorer === 'rework')).toBe(false)
    expect(fake.asked.some((a) => (a.scorer as string) === 'verbosity')).toBe(false)
    expect(fake.asked.some((a) => a.scorer === 'rework')).toBe(false)
  })
})

/** The deps a cron pass builds from what is saved, over the fake's judge. */
async function fromSettings(fake: Fake, env: NodeJS.ProcessEnv = {}): Promise<ScoringDeps> {
  const settings = await readSettings(getDb(), env)
  return { ...fake.deps(), rate: rateOf(settings), modelOf: modelOf(settings, env) }
}

describe('scorePasses, under the saved settings (#1101)', () => {
  it('judges every scorer at the sample of the environment when nothing is saved', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { role: 'builder' })
    await aPass(taskId, { role: 'merger' })
    const fake = new Fake()
    await scorePasses(await fromSettings(fake, { FACTORY_SCORER_SAMPLE: '100' }), 'trial')
    expect(fake.asked.map((a) => a.scorer).sort()).toEqual([
      'efficiency',
      'efficiency',
      'task_compliance',
    ])
  })

  it('records no verdict of a scorer whose sample was saved as 0, and records the others', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { role: 'builder' })
    await aPass(taskId, { role: 'merger' })
    await saveSettings(getDb(), { scorers: { task_compliance: { sample: 0 } } })
    const fake = new Fake()
    await scorePasses(await fromSettings(fake, { FACTORY_SCORER_SAMPLE: '100' }), 'trial')
    expect((await verdicts()).map((v) => v.scorer)).toEqual(['efficiency', 'efficiency'])
  })

  it('records no verdict of a scorer that was turned off', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { role: 'builder' })
    await aPass(taskId, { role: 'merger' })
    await saveSettings(getDb(), { scorers: { efficiency: { enabled: false } } })
    const fake = new Fake()
    await scorePasses(await fromSettings(fake, { FACTORY_SCORER_SAMPLE: '100' }), 'trial')
    expect((await verdicts()).map((v) => v.scorer)).toEqual(['task_compliance'])
  })

  it('records the model saved for one scorer on its verdicts, and the default on the others', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { role: 'builder' })
    await aPass(taskId, { role: 'merger' })
    await saveSettings(getDb(), { scorers: { task_compliance: { model: 'vendor/other-judge' } } })
    const fake = new Fake()
    const env = { FACTORY_SCORER_SAMPLE: '100', FACTORY_SCORER_MODEL: 'vendor/default-judge' }
    await scorePasses(await fromSettings(fake, env), 'trial')
    const by = Object.fromEntries((await verdicts()).map((v) => [v.scorer, v.judgeModel]))
    // Efficiency defaults to the Decisions API whatever FACTORY_SCORER_MODEL says (#1706).
    expect(by).toEqual({ task_compliance: 'vendor/other-judge', efficiency: DECISIONS_JUDGE_MODEL })
  })

  it('keeps what one save chose when a later save changes another field', async () => {
    await saveSettings(getDb(), { mode: 'auto', scorers: { task_compliance: { sample: 40 } } })
    const settings = await saveSettings(
      getDb(),
      { scorers: { task_compliance: { enabled: false } } },
      {},
    )
    expect(settings.mode).toBe('auto')
    expect(settings.scorers.find((s) => s.scorer === 'task_compliance')).toMatchObject({
      enabled: false,
      sample: 40,
    })
  })
})

const DAY = 24 * HOUR
const period = (from: number, to: number) => ({
  scorer: 'efficiency' as const,
  from: new Date(NOW.getTime() - from),
  to: new Date(NOW.getTime() - to),
})

describe('a backfill the owner asked for (#1101)', () => {
  it('says before anything runs what the period holds, what it adds and what stays unjudged', async () => {
    const taskId = await aTask(1)
    const runs = []
    for (let i = 0; i < 10; i++) runs.push(await aPass(taskId, { role: 'merger' }))
    // A reviewer is not a pass efficiency judges, so it is no pair of this scorer.
    await aPass(taskId, { role: 'reviewer' })
    for (const runId of runs.slice(0, 4)) {
      await getDb().insert(scorerVerdict).values({
        runId,
        taskId,
        scorer: 'efficiency',
        role: 'merger',
        outcome: 'judged',
        label: 'efficient',
        score: 1,
        judged: true,
        failed: false,
        reason: 'fine',
        judgeModel: 'm',
        costUsd: 0.02,
      })
    }
    const all = { ...period(DAY, 0), sample: 100 }
    expect(await previewBackfill(getDb(), all, NOW)).toEqual({
      already: 4,
      adds: 6,
      remaining: 0,
      estimatedUsd: expect.closeTo(0.12, 5),
    })
    expect(await verdicts()).toHaveLength(4)
    expect(await getDb().select().from(scorerBackfill)).toEqual([])
  })

  it('estimates no cost for a scorer that has no verdict with a cost yet', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { role: 'merger' })
    const preview = await previewBackfill(getDb(), { ...period(DAY, 0), sample: 100 }, NOW)
    expect(preview).toEqual({ already: 0, adds: 1, remaining: 0, estimatedUsd: null })
  })

  it('judges a pass older than the judging window, which the hourly sample alone never does', async () => {
    const taskId = await aTask(1)
    const old = new Date(NOW.getTime() - JUDGE_WINDOW_MS - DAY)
    await aPass(taskId, { role: 'merger', at: old })
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    expect(await verdicts()).toEqual([])

    await confirmBackfill(getDb(), { ...period(JUDGE_WINDOW_MS + 2 * DAY, 0), sample: 100 }, NOW)
    await scorePasses(fake.deps(), 'trial')
    expect((await verdicts()).map((v) => v.scorer)).toEqual(['efficiency'])
    const [backfill] = await getDb().select().from(scorerBackfill)
    expect(backfill?.doneAt).toEqual(NOW)
  })

  it('judges only its own scorer and only the passes of its period', async () => {
    const taskId = await aTask(1)
    const old = new Date(NOW.getTime() - JUDGE_WINDOW_MS - DAY)
    await aPass(taskId, { role: 'builder', at: old })
    await aPass(taskId, { role: 'merger', at: new Date(old.getTime() - 30 * DAY) })
    await confirmBackfill(getDb(), { ...period(JUDGE_WINDOW_MS + 2 * DAY, 0), sample: 100 }, NOW)
    const fake = new Fake()
    await scorePasses({ ...fake.deps(), rate: () => 0 }, 'trial')
    expect((await verdicts()).map((v) => [v.scorer, v.role])).toEqual([['efficiency', 'builder']])
  })

  it('goes on at the pace of a pass and ends only when nothing of the period is left', async () => {
    const taskId = await aTask(1)
    const old = new Date(NOW.getTime() - JUDGE_WINDOW_MS - DAY)
    for (let i = 0; i < PER_PASS + 3; i++) await aPass(taskId, { role: 'merger', at: old })
    await confirmBackfill(getDb(), { ...period(JUDGE_WINDOW_MS + 2 * DAY, 0), sample: 100 }, NOW)
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    expect(await verdicts()).toHaveLength(PER_PASS)
    expect((await getDb().select().from(scorerBackfill))[0]?.doneAt).toBeNull()
    await scorePasses(fake.deps(), 'trial')
    expect(await verdicts()).toHaveLength(PER_PASS + 3)
    expect((await getDb().select().from(scorerBackfill))[0]?.doneAt).toEqual(NOW)
  })

  it('leaves the hourly sample its share of a pass while a backfill has work', async () => {
    const taskId = await aTask(1)
    const old = new Date(NOW.getTime() - JUDGE_WINDOW_MS - DAY)
    for (let i = 0; i < 20; i++) await aPass(taskId, { role: 'builder', at: old })
    for (let i = 0; i < 20; i++) await aPass(taskId, { role: 'merger' })
    await confirmBackfill(
      getDb(),
      { ...period(JUDGE_WINDOW_MS + 2 * DAY, 2 * DAY), scorer: 'task_compliance', sample: 100 },
      NOW,
    )
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    const by = (await verdicts()).map((v) => v.scorer)
    expect(by.filter((s) => s === 'task_compliance')).toHaveLength(BACKFILL_FIRST)
    expect(by.filter((s) => s === 'efficiency')).toHaveLength(PER_PASS - BACKFILL_FIRST)
  })

  it("gives each open backfill its share of a pass, so a long one never holds back another scorer's", async () => {
    const taskId = await aTask(1)
    const old = new Date(NOW.getTime() - JUDGE_WINDOW_MS - DAY)
    for (let i = 0; i < 20; i++) await aPass(taskId, { role: 'merger', at: old })
    for (let i = 0; i < 20; i++) await aPass(taskId, { role: 'builder', at: old })
    const span = period(JUDGE_WINDOW_MS + 2 * DAY, 0)
    await confirmBackfill(getDb(), { ...span, scorer: 'task_compliance', sample: 100 }, NOW)
    await confirmBackfill(getDb(), { ...span, sample: 100 }, NOW)
    const fake = new Fake()
    await scorePasses({ ...fake.deps(), rate: () => 0 }, 'trial')
    const by = (await verdicts()).map((v) => v.scorer)
    // The whole pass is spent, and neither scorer gets more than one verdict over the other's half of it.
    expect(by).toHaveLength(PER_PASS)
    for (const scorer of ['efficiency', 'task_compliance'])
      expect(by.filter((s) => s === scorer).length).toBeGreaterThanOrEqual(PER_PASS / 2 - 1)
  })

  it('adds no verdict when the same period is confirmed again after the first is done', async () => {
    const taskId = await aTask(1)
    for (let i = 0; i < 3; i++) await aPass(taskId, { role: 'merger' })
    const fake = new Fake()
    const body = { ...period(DAY, 0), sample: 100 }
    await confirmBackfill(getDb(), body, NOW)
    await scorePasses({ ...fake.deps(), rate: () => 0 }, 'trial')
    expect(await verdicts()).toHaveLength(3)

    expect(await confirmBackfill(getDb(), body, NOW)).toMatchObject({ already: 3, adds: 0 })
    await scorePasses({ ...fake.deps(), rate: () => 0 }, 'trial')
    expect(await verdicts()).toHaveLength(3)
    const done = await getDb().select().from(scorerBackfill)
    expect(done.map((b) => b.doneAt)).toEqual([NOW, NOW])
  })

  it('stays open while a pair of it could not be asked about', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { role: 'builder' })
    await confirmBackfill(
      getDb(),
      { scorer: 'task_compliance', from: new Date(NOW.getTime() - DAY), to: NOW, sample: 100 },
      NOW,
    )
    const fake = new Fake()
    fake.failIssue = true
    await scorePasses({ ...fake.deps(), rate: () => 0 }, 'trial')
    expect(await verdicts()).toEqual([])
    expect((await getDb().select().from(scorerBackfill))[0]?.doneAt).toBeNull()
  })

  it('judges nothing while the mode is off', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { role: 'merger' })
    await confirmBackfill(getDb(), { ...period(DAY, 0), sample: 100 }, NOW)
    const fake = new Fake()
    await scorePasses(fake.deps(), 'off')
    expect(fake.asked).toEqual([])
  })
})

describe('a scorer written on the page (#1102)', () => {
  it('judges nothing while its draft pull request is open', async () => {
    const github = new FakeGithub()
    const repo = github
      .repo(FACTORY)
      .prepare()
      .files(
        'workspace',
        Object.fromEntries(Object.values(SCORER_FILES).map((p) => [p, readFileSync(p, 'utf8')])),
      )
    const draft = await openScorerDraft(
      { api: github, repository: FACTORY, base: async () => 'workspace', token: async () => 't' },
      {
        name: 'Test discipline',
        question: 'Did the agent run the tests?',
        roles: ['builder', 'reviewer', 'merger'],
        needsIssue: false,
        assess: 'Whether the tests were run.',
        outOfScope: 'Whether they pass.',
        labels: [
          { name: 'Ran them', score: 1, meaning: 'ran', cannotTell: false },
          { name: 'None', score: 0, meaning: 'none', cannotTell: false },
          { name: 'Unclear', score: 0, meaning: 'not shown', cannotTell: true },
        ],
      },
    )
    expect(repo.pulls.find((p) => p.number === draft.number)?.state).toBe('open')
    const taskId = await aTask(1)
    for (const role of ['builder', 'reviewer', 'merger'] as const) await aPass(taskId, { role })
    const fake = new Fake()
    fake.answer = failing

    await scorePasses(fake.deps(), 'auto')

    const scored = new Set((await verdicts()).map((v) => v.scorer))
    expect(scored.has(draft.key)).toBe(false)
    expect([...scored].every((key) => (SCORER_KEYS as readonly string[]).includes(key))).toBe(true)
    expect(fake.asked.some((a) => (a.scorer as string) === draft.key)).toBe(false)
  })
})

describe("the scorer of rework, computed from a finished task's history (#1236, #1947)", () => {
  const at = (msAgo: number) => new Date(NOW.getTime() - msAgo)
  const onlyRework = (fake: Fake): ScoringDeps => ({
    ...fake.deps(),
    rate: (scorer) => (scorer === 'rework' ? 100 : 0),
  })
  const missingTest = { severity: 'major', file: 'src/a.ts', issue: 'parse() has no test' }

  async function aReview(
    taskId: number,
    round: number,
    verdict: 'approve' | 'changes',
    findings: unknown[] = [],
    reviewer = 'claude-code',
  ) {
    await getDb()
      .insert(review)
      .values({
        taskId,
        round,
        sha: `sha${round}`,
        reviewer,
        verdict,
        summary: `round ${round}`,
        findings,
        at: at(3 * HOUR - round * 60_000),
      })
  }

  async function aStage(
    taskId: number,
    stage: 'intake' | 'build' | 'review' | 'done',
    detail: object,
    ago = 2 * HOUR,
  ) {
    await getDb()
      .insert(stageEvent)
      .values({ taskId, stage, detail, at: at(ago) })
  }

  it('passes a task approved in its first round, with no judge asked and nothing sent to LoopTrace', async () => {
    const taskId = await aTask(1, FACTORY, 'done')
    const runId = await aPass(taskId, { at: at(3 * HOUR) })
    await aStage(taskId, 'build', { attempt: 1 })
    await aReview(taskId, 1, 'approve')
    await aStage(taskId, 'done', {})
    const fake = new Fake()
    expect(await scorePasses(onlyRework(fake), 'trial')).toMatchObject({ judged: 1, failed: 0 })
    expect(fake.asked).toEqual([])
    expect(fake.issueReads).toBe(0)
    expect(await verdicts()).toMatchObject([
      {
        runId,
        taskId,
        scorer: 'rework',
        role: 'builder',
        label: 'no_avoidable_rework',
        judged: true,
        failed: false,
        judgeModel: HISTORY_JUDGE,
        fingerprint: null,
        costUsd: 0,
      },
    ])
  })

  it('records no verdict that could tell for rounds that asked for changes with no send-back, on its first builder pass, once', async () => {
    const taskId = await aTask(2, FACTORY, 'done')
    const first = await aPass(taskId, { at: at(3 * HOUR) })
    await aPass(taskId, { at: at(2.5 * HOUR), attempt: 2 })
    await aPass(taskId, { role: 'reviewer', at: at(2.4 * HOUR) })
    await aStage(taskId, 'build', { attempt: 1 })
    await aReview(taskId, 1, 'changes', [missingTest])
    await aStage(taskId, 'build', { attempt: 2, rework: true })
    await aReview(taskId, 2, 'changes', [missingTest])
    await aReview(taskId, 3, 'approve')
    await aStage(taskId, 'done', {})
    const fake = new Fake()
    expect(await scorePasses(onlyRework(fake), 'trial')).toMatchObject({ judged: 1, failed: 0 })
    expect(fake.asked).toEqual([])
    expect(await verdicts()).toMatchObject([
      {
        runId: first,
        scorer: 'rework',
        label: 'insufficient_evidence',
        judged: false,
        failed: false,
      },
    ])
    await scorePasses(onlyRework(fake), 'trial')
    expect(await verdicts()).toHaveLength(1)
  })

  it('waits for a task whose integration waits for CI, and fails it once CI sent it back and it settled', async () => {
    const taskId = await aTask(9, FACTORY, 'done')
    const first = await aPass(taskId, { at: at(5 * HOUR) })
    await aStage(taskId, 'build', { attempt: 1 }, 5 * HOUR)
    await aReview(taskId, 1, 'approve')
    await aStage(taskId, 'done', { awaitingCi: true }, 4 * HOUR)
    await getDb().update(task).set({ awaitingCiSha: 'sha1' }).where(eq(task.id, taskId))
    const fake = new Fake()
    await scorePasses(onlyRework(fake), 'trial')
    expect(await verdicts()).toEqual([])

    // CI failed and sent it back: a new pass, done again two hours later.
    await aStage(
      taskId,
      'intake',
      { decision: 'request_changes', note: 'ci red', automatic: true },
      3 * HOUR,
    )
    await aPass(taskId, { at: at(2.5 * HOUR), attempt: 2 })
    await aStage(taskId, 'done', {}, HOUR)
    await getDb().update(task).set({ awaitingCiSha: null }).where(eq(task.id, taskId))
    await scorePasses(onlyRework(fake), 'trial')
    expect(fake.asked).toEqual([])
    expect(await verdicts()).toMatchObject([
      { runId: first, label: 'severe_avoidable_rework', judged: true, failed: true },
    ])
  })

  it('judges a task that finished in the window though its first pass ran before it, in the sample and in a backfill', async () => {
    const taskId = await aTask(10, FACTORY, 'done')
    const first = await aPass(taskId, { at: at(8 * DAY) })
    await aStage(taskId, 'build', { attempt: 1 }, 8 * DAY)
    await aReview(taskId, 1, 'approve')
    await aStage(taskId, 'done', {}, 2 * HOUR)
    expect(
      await previewBackfill(
        getDb(),
        { scorer: 'rework', from: at(DAY), to: NOW, sample: 100 },
        NOW,
      ),
    ).toMatchObject({ already: 0, adds: 1, remaining: 0 })
    // A scorer of a pass does not take a pass from before its window.
    expect(
      await previewBackfill(
        getDb(),
        { scorer: 'efficiency', from: at(DAY), to: NOW, sample: 100 },
        NOW,
      ),
    ).toMatchObject({ adds: 0 })
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    expect(await verdicts()).toMatchObject([
      { runId: first, scorer: 'rework', label: 'no_avoidable_rework' },
    ])
  })

  it('fails a guided send-back that stood, though every round approved, and asks no judge', async () => {
    const taskId = await aTask(11, FACTORY, 'done')
    const first = await aPass(taskId, { at: at(3 * HOUR) })
    await aStage(taskId, 'build', { attempt: 1 }, 3 * HOUR)
    await aReview(taskId, 1, 'approve')
    await aStage(
      taskId,
      'intake',
      { decision: 'request_changes', note: 'rename it', decisionId: 1 },
      2.5 * HOUR,
    )
    await aPass(taskId, { at: at(2.4 * HOUR), conversation: true })
    await aStage(taskId, 'build', { attempt: 1, conversation: true }, 2.4 * HOUR)
    await aReview(taskId, 2, 'approve')
    await aStage(taskId, 'done', {}, 2 * HOUR)
    const fake = new Fake()
    await scorePasses(onlyRework(fake), 'trial')
    expect(fake.asked).toEqual([])
    expect(await verdicts()).toMatchObject([
      { runId: first, label: 'severe_avoidable_rework', failed: true },
    ])
  })

  it('records the label that could not tell for a send-back that was withdrawn and a retry of the environment', async () => {
    const taskId = await aTask(12, FACTORY, 'done')
    const first = await aPass(taskId, { at: at(3 * HOUR) })
    await aStage(taskId, 'build', { attempt: 1 }, 3 * HOUR)
    await aStage(
      taskId,
      'intake',
      { decision: 'request_changes', note: 'oops', withdrawn: true },
      2.8 * HOUR,
    )
    await aStage(taskId, 'build', { attempt: 2 }, 2.6 * HOUR)
    await aReview(taskId, 1, 'approve')
    await aStage(taskId, 'done', {}, 2 * HOUR)
    const fake = new Fake()
    await scorePasses(onlyRework(fake), 'trial')
    expect(fake.asked).toEqual([])
    expect(await verdicts()).toMatchObject([
      { runId: first, label: 'insufficient_evidence', judged: false, failed: false },
    ])
  })

  it('leaves a task that is not finished, or moved too recently, for later', async () => {
    await aPass(await aTask(3, FACTORY, 'review'), { at: at(3 * HOUR) })
    const moving = await aTask(4, FACTORY, 'done')
    await aPass(moving, { at: at(3 * HOUR) })
    await aStage(moving, 'done', {}, 5 * 60_000)
    const fake = new Fake()
    await scorePasses(onlyRework(fake), 'trial')
    expect(await verdicts()).toEqual([])
  })

  it('counts tasks, not passes, in a backfill preview', async () => {
    for (const n of [5, 6]) {
      const taskId = await aTask(n, FACTORY, 'released')
      await aPass(taskId, { at: at(3 * HOUR) })
      await aPass(taskId, { at: at(2 * HOUR), attempt: 2 })
      await aStage(taskId, 'done', {}, HOUR)
    }
    await aPass(await aTask(7), { at: at(3 * HOUR) })
    const preview = await previewBackfill(
      getDb(),
      { scorer: 'rework', from: at(DAY), to: NOW, sample: 100 },
      NOW,
    )
    expect(preview).toMatchObject({ already: 0, adds: 2, remaining: 0 })
  })

  it('closes a calibration run left open for it, and never queues one, so no judge is asked (#1947)', async () => {
    await getDb().insert(scorerCalibration).values({
      scorer: 'rework',
      judgeModel: 'judge-model',
      fingerprint: 'old',
      requestedBy: 'owner',
    })
    const fake = new Fake()
    await scorePasses(quiet(fake), 'trial')
    expect(fake.asked).toEqual([])
    const runs = await getDb().select().from(scorerCalibration)
    expect(runs.filter((r) => r.scorer === 'rework').map((r) => r.doneAt)).toEqual([NOW])
  })

  async function reworkFailures(judgeModel: string) {
    const taskId = await aTask(8, FACTORY, 'done')
    const runs = []
    for (let i = 0; i < FAILURES_DUE; i++) runs.push(await aPass(taskId))
    await getDb()
      .insert(scorerVerdict)
      .values(
        runs.map((runId) => ({
          runId,
          taskId,
          scorer: 'rework',
          role: 'builder',
          outcome: 'judged' as const,
          label: 'severe_avoidable_rework',
          score: 0,
          judged: true,
          failed: true,
          reason: 'a send-back of the work stood',
          judgeModel,
        })),
      )
  }

  it('files its failures in auto with no calibration, as a calibrated judge does (#1947)', async () => {
    await reworkFailures(HISTORY_JUDGE)
    const fake = new Fake()
    expect(await scorePasses(quiet(fake), 'auto')).toMatchObject({ proposed: 1 })
    expect(fake.opened).toHaveLength(1)
    expect(await proposals()).toMatchObject([
      { scorer: 'rework', role: 'builder', mode: 'auto', outcome: 'proposed', issueNumber: 71 },
    ])
  })

  it('records the failures a model judge once gave as in trial, and files none of them', async () => {
    await reworkFailures('m')
    const fake = new Fake()
    expect(await scorePasses(quiet(fake), 'auto')).toMatchObject({ proposed: 1 })
    expect(fake.opened).toEqual([])
    expect(await proposals()).toMatchObject([
      { scorer: 'rework', role: 'builder', mode: 'trial', outcome: 'proposed', issueNumber: null },
    ])
  })
})

/** A response of the Decisions API as recorded on 2026-12-29. */
const recordedDecision = (name: 'choice' | 'refusal'): unknown =>
  JSON.parse(
    readFileSync(
      join(__dirname, `../../test/recorded/openai-decisions-2026-12-29-${name}.json`),
      'utf8',
    ),
  )

describe('scorePasses, with the Decisions judge (#1706)', () => {
  /** The fake's deps with efficiency judged by the Decisions backend over a fetch that answers `body`. */
  function decisionsDeps(fake: Fake, body: unknown): ScoringDeps {
    const fetch = async () =>
      new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    return {
      ...fake.deps(),
      modelOf: () => DECISIONS_JUDGE_MODEL,
      judge: (scorer) => decisionsJudge(scorerOf(scorer)!, { apiKey: 'not-a-key', fetch }),
    }
  }

  it('records the label, the passing probability, the confidence, the cost and its own fingerprint', async () => {
    const taskId = await aTask(1)
    const runId = await aPass(taskId, { role: 'merger' })
    const result = await scorePasses(decisionsDeps(new Fake(), recordedDecision('choice')), 'trial')
    expect(result).toMatchObject({ judged: 1, failed: 0, invalid: 0, retry: 0 })
    const [row] = await verdicts()
    expect(row).toMatchObject({
      runId,
      scorer: 'efficiency',
      outcome: 'judged',
      label: 'efficient',
      judged: true,
      failed: false,
      judgeModel: DECISIONS_JUDGE_MODEL,
      fingerprint: instructionsFingerprint('efficiency', DECISIONS_JUDGE_MODEL),
      confidence: 0.8,
      cause: null,
    })
    expect(row!.passProbability).toBeCloseTo(0.96, 5)
    expect(row!.costUsd).toBeCloseTo(4555 * DECISIONS_USD_PER_INPUT_TOKEN, 9)
    expect(row!.fingerprint).not.toBe(instructionsFingerprint('efficiency', 'judge-model'))
    expect(row!.reason).toMatch(/^Decisions chose "efficient"/)
  })

  it('records a refusal as a judge that could not tell, neither a pass nor a failure', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { role: 'merger' })
    await scorePasses(decisionsDeps(new Fake(), recordedDecision('refusal')), 'trial')
    const [row] = await verdicts()
    expect(row).toMatchObject({
      outcome: 'judged',
      label: 'insufficient_evidence',
      judged: false,
      failed: false,
      passProbability: null,
    })
  })
})

describe('the change a task-compliance judge reads (#2041)', () => {
  const FROM = 'a'.repeat(40)
  const SHA = 'b'.repeat(40)
  const block = (message: string) =>
    message.slice(message.indexOf('<change>'), message.indexOf('</change>') + 9)

  /** A builder pass, its push with the commits it recorded, then a review and a release after it. */
  async function aPushedPass() {
    const taskId = await aTask(1)
    const runId = await aPass(taskId)
    const after = (minutes: number) => new Date(NOW.getTime() - HOUR + minutes * 60_000)
    await getDb()
      .insert(stageEvent)
      .values([
        {
          taskId,
          stage: 'push',
          detail: { branch: 'factory/1', builder: true, from: FROM, sha: SHA },
          at: after(1),
        },
        { taskId, stage: 'review', detail: { sha: SHA, note: 'later-review-stage' }, at: after(5) },
        { taskId, stage: 'released', detail: { note: 'later-release-stage' }, at: after(9) },
      ])
    await getDb()
      .insert(review)
      .values({
        taskId,
        round: 1,
        sha: SHA,
        reviewer: 'codex',
        verdict: 'approve',
        summary: 'later-review-summary',
        findings: [],
        at: after(5),
      })
    return { taskId, runId }
  }

  it('shows the task-compliance judge the commits its pass pushed, and never what became of them', async () => {
    await aPushedPass()
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    const compliance = fake.asked.find((a) => a.scorer === 'task_compliance')!.message
    expect(compliance).toContain(
      `<change>\nCommit ${SHA}, pushed by this pass, compared with commit ${FROM}, where it started.`,
    )
    expect(compliance).toContain('--- src/a.ts\n@@ -1 +1 @@\n-old\n+new')
    for (const later of ['later-review-summary', 'later-review-stage', 'later-release-stage']) {
      expect(compliance).not.toContain(later)
    }
    // Only the task-compliance judge read a comparison, once, of exactly the pass's commits.
    expect(fake.changeReads).toEqual([[FACTORY, FROM, SHA]])
    expect(fake.asked.find((a) => a.scorer === 'efficiency')!.message).not.toContain('<change>')
  })

  it('gives the owner the same change in the evidence view as the judge read', async () => {
    const { runId } = await aPushedPass()
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    const judged = fake.asked.find((a) => a.scorer === 'task_compliance')!.message
    const shown = await evidenceOf(getDb(), runId, 'task_compliance', fake.readChange)
    expect(block(shown!)).toBe(block(judged))
    expect(block(judged)).toContain(SHA)
  })

  it('reads no comparison for the efficiency evidence', async () => {
    const { runId } = await aPushedPass()
    const fake = new Fake()
    expect(await evidenceOf(getDb(), runId, 'efficiency', fake.readChange)).not.toContain(
      '<change>',
    )
    expect(fake.changeReads).toEqual([])
  })

  it('tells the judge the change is unavailable when it cannot be read, and still judges', async () => {
    await aPushedPass()
    const fake = new Fake()
    fake.readChange = async () => {
      throw new Error('404 comparing')
    }
    // Each judge answers with a label of its own scorer, so only an unreadable change could spoil the verdict.
    fake.answer = (scorer) =>
      scorer === 'efficiency'
        ? '{"label":"efficient","reason":"fine"}'
        : '{"label":"fully_compliant","reason":"did it"}'
    await scorePasses(fake.deps(), 'trial')
    const compliance = fake.asked.find((a) => a.scorer === 'task_compliance')!.message
    expect(compliance).toContain(
      'The change of this pass is not available: the change could not be read: 404 comparing.',
    )
    expect(await verdicts()).toMatchObject([
      { scorer: 'efficiency', outcome: 'judged' },
      { scorer: 'task_compliance', outcome: 'judged' },
    ])
  })
})
