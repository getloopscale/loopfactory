import { and, asc, desc, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentEvent,
  agentRun,
  changePlan,
  coordinatorAction,
  decision,
  delivery,
  finding,
  evidence,
  ingress,
  question,
  review,
  stageEvent,
  task,
  watch,
  releaseWait,
  repository,
  selfDeployAttempt,
  TASK_STAGES,
} from '../db/schema'
import { COLUMNS } from '../../shared/panel'
import { FakeGithub } from '../../test/fake-github'

import {
  ActionRefused,
  approve,
  acknowledgeWatch,
  conflictNote,
  resolveFinding,
  type FindingAction,
  releaseTask,
  requestChanges,
  requestWaitingChanges,
  withdrawSendBack,
  resolveElsewhere,
  cancelTask,
  retry,
  retryAutomatically,
  sendBackAutomatically,
  sendBackConflictAutomatically,
  type ActionDeps,
} from './actions'
import {
  coordinatorActions,
  health,
  inbox,
  inboxQueueAlerts,
  listCockpitTasks,
  listTasks,
  roleModels,
  taskDetail,
} from './queries'
import { runContinuation } from '../factory/run-support'
import { sendBackWithdrawn } from '../factory/send-back'
import { retryWaiting, runConflictRetries, runDueRetries } from './retry-waiting'
import { stageStream } from './stream'
import { eventsOf, pruneTranscripts } from '../factory/transcript-store'
import { inTransaction } from '../factory/resume-queue'
import { jobBackend } from '../factory/job-backend'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  // The board reads each queued card's place from LoopZero's job table, which its own migration creates.
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query(
    'truncate table agent_event, finding, agent_run, watch, delivery, decision, question, review, evidence, stage_event, task, ingress restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

let seeded = 0
async function seed(
  stage: string,
  fields: Partial<typeof task.$inferInsert> = {},
  events: { stage: string; detail?: object }[] = [],
): Promise<number> {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `d-${++seeded}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: 'paulo/app',
      issueNumber: seeded,
      issueTitle: `Issue ${seeded}`,
      stage: stage as never,
      ...fields,
    })
    .returning({ id: task.id })
  for (const e of events) {
    await db
      .insert(stageEvent)
      .values({ taskId: t.id, stage: e.stage as never, detail: e.detail ?? null })
  }
  return t.id
}

describe('listCockpitTasks', () => {
  it('returns every undelivered task, the latest N delivered and the total', async () => {
    const building = await seed('build')
    const failed = await seed('failed')
    const merging = await seed('done', { headSha: 'abc' })
    // Integrated, but waiting for the checks of its integration branch: the Cockpit can show it held.
    const waiting = await seed('done', { mergedSha: 'm0', awaitingCiSha: 'm0' })
    await seed('cancelled')
    const delivered: number[] = []
    for (let n = 0; n < 5; n++)
      delivered.push(await seed('done', { mergedSha: `m${n + 1}` }, [{ stage: 'done' }]))
    delivered.push(await seed('released', {}, [{ stage: 'released' }]))
    delivered.push(await seed('done', { resolvedSha: 'r1' }, [{ stage: 'done' }]))
    // Each delivered task's last activity is a day later than the one before it.
    for (const [n, id] of delivered.entries())
      await getPool().query(
        `update stage_event set at = now() - interval '30 days' + ($1 || ' days')::interval where task_id = $2`,
        [n, id],
      )

    const { tasks, deliveredTotal } = await listCockpitTasks(getDb(), 3)

    expect(deliveredTotal).toBe(7)
    expect(new Set(tasks.map((t) => t.id))).toEqual(
      new Set([building, failed, merging, waiting, ...delivered.slice(-3)]),
    )
  })

  it('returns no delivered task for 0 and still counts them', async () => {
    const open = await seed('review')
    await seed('released', {}, [{ stage: 'released' }])

    const { tasks, deliveredTotal } = await listCockpitTasks(getDb(), 0)

    expect(tasks.map((t) => t.id)).toEqual([open])
    expect(deliveredTotal).toBe(1)
  })
})

describe('listTasks', () => {
  it('builds a card per task with its column, attempts, cost and last activity', async () => {
    const id = await seed(
      'done',
      { headSha: 'abc', pullRequestUrl: 'https://github.com/paulo/app/pull/1', costUsd: 0.21 },
      [{ stage: 'verify' }, { stage: 'review' }, { stage: 'verify' }, { stage: 'done' }],
    )
    await seed('failed')

    const cards = await listTasks(getDb())

    const card = cards.find((c) => c.id === id)!
    expect(card).toMatchObject({
      stage: 'done',
      column: 'merge',
      attempts: 2,
      costUsd: 0.21,
      pullRequestUrl: 'https://github.com/paulo/app/pull/1',
      approved: false,
      integrated: false,
      resolved: false,
      retryable: null,
    })
    expect(cards.find((c) => c.id !== id)?.column).toBe('attention')
    expect(new Set(cards.map((c) => c.column))).toEqual(new Set(['merge', 'attention']))
  })

  it('leaves a cancelled task off the board, since its issue was withdrawn and nobody has anything to do', async () => {
    const kept = await seed('failed')
    const withdrawn = await seed('cancelled', {}, [
      { stage: 'cancelled', detail: { reason: 'closed' } },
    ])

    const ids = (await listTasks(getDb())).map((c) => c.id)

    expect(ids).toContain(kept)
    expect(ids).not.toContain(withdrawn)
  })

  it('names the agent at work on a running card, and the last one on a card that stopped', async () => {
    const reviewing = await seed('review', {}, [
      { stage: 'plan', detail: { harness: 'claude-code' } },
      { stage: 'build', detail: { harness: 'claude-code', model: 'opus', attempt: 1 } },
      { stage: 'verify', detail: { checks: ['tests'], attempt: 1 } },
      { stage: 'review', detail: { reviewer: 'codex', model: 'gpt-6.1-terra', attempt: 2 } },
    ])
    const stopped = await seed('failed', {}, [
      { stage: 'build', detail: { harness: 'codex', attempt: 1 } },
      { stage: 'failed', detail: { error: 'x' } },
    ])

    const cards = await listTasks(getDb())

    expect(cards.find((c) => c.id === reviewing)).toMatchObject({
      working: { step: 'reviewing', agent: 'codex', model: 'gpt-6.1-terra', attempt: 2 },
      lastAgent: { agent: 'codex', model: 'gpt-6.1-terra' },
    })
    expect(cards.find((c) => c.id === stopped)).toMatchObject({
      working: null,
      lastAgent: { agent: 'codex', model: null },
    })
  })

  it('counts the attempts of the current run, not the ones a retry started over', async () => {
    const id = await seed('verify', {}, [
      { stage: 'intake' },
      { stage: 'verify' },
      { stage: 'verify' },
      { stage: 'verify' },
      { stage: 'failed' },
      { stage: 'intake', detail: { decision: 'retry' } },
      { stage: 'verify' },
    ])

    const [card] = await listTasks(getDb())

    expect(card.id).toBe(id)
    expect(card.attempts).toBe(1)
  })

  it('counts the attempts the timeline labels, not each run of the checks', async () => {
    const id = await seed('released', {}, [
      { stage: 'intake' },
      { stage: 'verify', detail: { attempt: 3 } },
      { stage: 'failed' },
      { stage: 'intake', detail: { decision: 'retry' } },
      { stage: 'verify', detail: { sha: '7c64cdc', attempt: 1 } },
      { stage: 'verify', detail: { sha: '71cd01f', attempt: 1 } },
      { stage: 'verify', detail: { sha: 'aaaaaaa', attempt: 'x' } },
      { stage: 'verify', detail: { sha: '6bb6ece', attempt: 2 } },
      { stage: 'done' },
    ])

    const card = (await listTasks(getDb())).find((c) => c.id === id)!

    expect(card.attempts).toBe(2)
  })

  it("counts a task's attempts and automatic retries from its own events, whatever other tasks did later", async () => {
    // The environment failed this task three times, each followed by an automatic retry.
    const first = await seed('failed', {}, [
      { stage: 'intake' },
      { stage: 'verify' },
      { stage: 'failed', detail: { error: '403: team is blocked: spend_limit' } },
      { stage: 'intake', detail: { decision: 'retry', automatic: true } },
      { stage: 'failed', detail: { error: '403: team is blocked: spend_limit' } },
      { stage: 'intake', detail: { decision: 'retry', automatic: true } },
      { stage: 'failed', detail: { error: '403: team is blocked: spend_limit' } },
      { stage: 'intake', detail: { decision: 'retry', automatic: true } },
      { stage: 'verify' },
      { stage: 'failed', detail: { error: '403: team is blocked: spend_limit' } },
    ])
    // A person started another task after all of that.
    await seed('verify', {}, [{ stage: 'intake' }, { stage: 'verify' }])

    const card = (await listTasks(getDb())).find((c) => c.id === first)!

    // Three automatic retries are the limit: it does not run again on its own.
    expect(card.retryAt).toBeNull()
    expect(card.attempts).toBe(1)
  })

  it('keeps the automatic-run and attempt counts when a send-back is withdrawn', async () => {
    const auto = { decision: 'retry', automatic: true }
    const failed = { error: '403: team is blocked: spend_limit' }
    const id = await seed('failed', {}, [
      { stage: 'intake' },
      { stage: 'verify' },
      { stage: 'failed', detail: failed },
      { stage: 'intake', detail: auto },
      { stage: 'failed', detail: failed },
      { stage: 'intake', detail: auto },
      { stage: 'failed', detail: failed },
      { stage: 'intake', detail: auto },
      { stage: 'verify' },
      { stage: 'failed', detail: failed },
      // A person sent it back and withdrew it: the task went back to failed.
      { stage: 'intake', detail: { decision: 'request_changes', withdrawn: true } },
      { stage: 'failed', detail: { ...failed, withdrawnDecisionId: 1 } },
    ])

    const card = (await listTasks(getDb())).find((c) => c.id === id)!

    // Still at the limit of automatic retries, and the verify before the withdrawn intake still counts.
    expect(card.retryAt).toBeNull()
    expect(card.attempts).toBe(1)
  })

  it('puts every stage in a column that exists on the board', async () => {
    for (const stage of [
      'intake',
      'sandbox',
      'build',
      'push',
      'verify',
      'review',
      'pr',
      'waiting',
      'done',
      'handoff',
      'failed',
    ]) {
      await seed(stage)
    }
    const cards = await listTasks(getDb())
    const known = new Set(COLUMNS.map((c) => c.id))
    expect(cards).toHaveLength(11)
    for (const card of cards) expect(known.has(card.column), card.stage).toBe(true)
  })

  it('shows an approval only for the commit the person approved', async () => {
    const id = await seed('done', { headSha: 'sha-1' })
    await getDb().insert(decision).values({ taskId: id, kind: 'approve', sha: 'sha-1' })
    expect((await listTasks(getDb()))[0].approved).toBe(true)

    await getDb().update(task).set({ headSha: 'sha-2' }).where(eq(task.id, id))
    expect((await listTasks(getDb()))[0].approved).toBe(false)
  })

  it('puts a failure that passes by itself in its own column, by what the last failure said', async () => {
    const quota = await seed('failed', {}, [{ stage: 'failed', detail: { quota: true } }])
    const network = await seed('failed', {}, [
      { stage: 'failed', detail: { error: 'git push: remote rejected' } },
    ])
    const work = await seed('failed', {}, [
      { stage: 'failed', detail: { error: 'the agent made no change' } },
    ])
    const healed = await seed('failed', {}, [
      { stage: 'failed', detail: { quota: true } },
      { stage: 'failed', detail: { error: 'the agent made no change' } },
    ])
    const running = await seed('build', {}, [{ stage: 'failed', detail: { quota: true } }])

    const cards = new Map((await listTasks(getDb())).map((c) => [c.id, c]))

    expect(cards.get(quota)).toMatchObject({ column: 'retrying', retryable: 'quota' })
    expect(cards.get(network)).toMatchObject({ column: 'retrying', retryable: 'environment' })
    expect(cards.get(work)).toMatchObject({ column: 'attention', retryable: null })
    expect(cards.get(healed)).toMatchObject({ column: 'attention', retryable: null })
    expect(cards.get(running)).toMatchObject({ column: 'working', retryable: null })
  })
})

describe('roleModels', () => {
  const pass = (taskId: number | null, over: Partial<typeof agentRun.$inferInsert>) =>
    getDb()
      .insert(agentRun)
      .values({
        taskId,
        role: 'builder',
        harness: 'claude-code',
        attempt: 1,
        durationMs: 1000,
        ok: true,
        ...over,
      })

  it('names the latest model of each agent in each role, from task passes only', async () => {
    const id = await seed('done')
    const at = (h: number) => new Date(Date.UTC(2026, 10, 27, h))
    await pass(id, { model: 'old', at: at(1) })
    await pass(id, { model: 'claude-sonnet-5-5', at: at(2) })
    await pass(id, { model: null, at: at(3) })
    await pass(id, { model: 'default', at: at(4) })
    await pass(id, { harness: 'codex', model: 'gpt-6.1-sol', at: at(2) })
    await pass(id, { role: 'security', model: 'claude-sonnet-5-5', at: at(2) })
    await pass(null, { model: 'external', at: at(5) })

    expect(await roleModels(getDb())).toEqual({
      builder: { 'claude-code': 'claude-sonnet-5-5', codex: 'gpt-6.1-sol' },
      security: { 'claude-code': 'claude-sonnet-5-5' },
    })
  })

  it('has nothing for a role that never ran', async () => {
    expect(await roleModels(getDb())).toEqual({})
  })
})

describe('listTasks and the lead time', () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000)

  beforeEach(async () => {
    await getPool().query('truncate table repository restart identity cascade')
  })

  it("runs the clock of a task not delivered yet against the factory's default limits", async () => {
    const onTrack = await seed('build', { createdAt: hoursAgo(1) })
    const atRisk = await seed('verify', { createdAt: hoursAgo(3) })
    const overdue = await seed('failed', { createdAt: hoursAgo(9) })

    const cards = new Map((await listTasks(getDb())).map((c) => [c.id, c]))

    expect(cards.get(onTrack)?.leadTime).toMatchObject({ status: 'on_track', running: true })
    expect(cards.get(atRisk)?.leadTime).toMatchObject({ status: 'at_risk', running: true })
    expect(cards.get(overdue)?.leadTime).toMatchObject({ status: 'overdue', running: true })
    expect(cards.get(atRisk)?.leadTime?.minutes).toBeGreaterThanOrEqual(179)
  })

  it('stops the clock at the last delivery of a delivered task', async () => {
    const id = await seed('done', { createdAt: hoursAgo(10) })
    await getDb()
      .insert(stageEvent)
      .values([
        { taskId: id, stage: 'done', at: hoursAgo(9.5) },
        { taskId: id, stage: 'done', at: hoursAgo(9) },
      ])

    const card = (await listTasks(getDb())).find((c) => c.id === id)!

    expect(card.leadTime).toEqual({ minutes: 60, status: 'on_track', running: false })
  })

  it('shows the risk of a handed-over task, from its handoff event', async () => {
    const id = await seed('handoff')
    const risk = { sha: 'abc', level: 'high', reasons: ['src/auth/x.ts matches high: **/auth/**'] }
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'handoff', detail: { risk } })

    const card = (await listTasks(getDb())).find((c) => c.id === id)!

    expect(card.risk).toEqual(risk)
  })

  it("uses the repository's own limits where it set them", async () => {
    await getDb()
      .insert(repository)
      .values({ fullName: 'paulo/app', leadTimeAtRiskMinutes: 30, leadTimeOverdueMinutes: 50 })
    const id = await seed('build', { createdAt: hoursAgo(0.75) })

    const card = (await listTasks(getDb())).find((c) => c.id === id)!

    expect(card.leadTime).toMatchObject({ status: 'at_risk', running: true })
  })
})

describe('listTasks and an integration that waits for the repository checks', () => {
  it('says which finished tasks wait for the required checks to merge', async () => {
    const waiting = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc' })
    const refused = await seed('done', { headSha: 'def' })

    const cards = new Map((await listTasks(getDb())).map((c) => [c.id, c]))

    expect(cards.get(waiting)).toMatchObject({ waitingForChecks: true, integrated: false })
    expect(cards.get(refused)).toMatchObject({ waitingForChecks: false })
  })

  it('shows the checks and the branch a red integration branch holds a task on, for its commit only', async () => {
    const hold = { sha: 'abc', checks: ['lint'], since: '2026-11-17T09:00:00.000Z' }
    const held = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc' }, [
      { stage: 'done', detail: { baseHold: hold } },
    ])
    const slow = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc' }, [
      { stage: 'done', detail: {} },
    ])
    const stale = await seed('done', { headSha: 'new', awaitingCiSha: 'new' }, [
      { stage: 'done', detail: { baseHold: hold } },
    ])

    const cards = new Map((await listTasks(getDb())).map((c) => [c.id, c]))

    expect(cards.get(held)?.waitingOnBase).toEqual({
      branch: 'workspace',
      checks: ['lint'],
      since: hold.since,
    })
    expect(cards.get(slow)?.waitingOnBase).toBeNull()
    expect(cards.get(stale)?.waitingOnBase).toBeNull()
  })
})

describe('listTasks and the size of the change', () => {
  it('shows the lines of the latest event that carries them, and nothing for a task never measured', async () => {
    const change = {
      sha: 'abc',
      added: 40,
      removed: 5,
      testAdded: 10,
      testRemoved: 1,
      files: 3,
      paths: ['a'],
    }
    const measured = await seed('done', { headSha: 'abc' }, [
      { stage: 'merge', detail: { change } },
      { stage: 'done', detail: { change: { ...change, added: 20, testAdded: 0 } } },
    ])
    const older = await seed('done', { headSha: 'abc' }, [{ stage: 'done', detail: {} }])

    const cards = new Map((await listTasks(getDb())).map((c) => [c.id, c]))

    expect(cards.get(measured)?.change).toEqual({ added: 20, removed: 6, files: 3 })
    expect(cards.get(older)?.change).toBeNull()
  })
})

describe('listTasks and a delivered task that went back', () => {
  const conflict = { decision: 'request_changes', automatic: true, note: conflictNote('workspace') }

  it('marks a task sent back from done with why, when and the note, until it is done again', async () => {
    const back = await seed('intake', {}, [
      { stage: 'done' },
      { stage: 'intake', detail: conflict },
    ])
    const againDone = await seed('done', {}, [
      { stage: 'done' },
      { stage: 'intake', detail: conflict },
      { stage: 'done' },
    ])
    const released = await seed('released', {}, [{ stage: 'done' }, { stage: 'released' }])
    const neverDone = await seed('build', {}, [{ stage: 'intake' }, { stage: 'build' }])

    const cards = new Map((await listTasks(getDb())).map((c) => [c.id, c]))

    expect(cards.get(back)?.returned).toMatchObject({
      reason: 'base_conflict',
      note: conflict.note,
    })
    expect(Number.isNaN(Date.parse(cards.get(back)?.returned?.at ?? ''))).toBe(false)
    expect(cards.get(againDone)?.returned).toBeNull()
    expect(cards.get(released)?.returned).toBeNull()
    expect(cards.get(neverDone)?.returned).toBeNull()
  })

  it('keeps the mark through the stages of the run that follows, and reads only its own events', async () => {
    const working = await seed('verify', {}, [
      { stage: 'done', detail: { integrationError: 'Pull Request has merge conflicts' } },
      { stage: 'intake', detail: { decision: 'retry', automatic: true, note: '' } },
      { stage: 'sandbox' },
      { stage: 'verify' },
    ])
    await seed('intake', {}, [
      { stage: 'done' },
      { stage: 'intake', detail: { decision: 'retry' } },
    ])

    const cards = new Map((await listTasks(getDb())).map((c) => [c.id, c]))

    expect(cards.get(working)?.returned).toMatchObject({ reason: 'base_conflict', note: null })
  })
})

describe('listTasks and the retries the factory makes on its own', () => {
  const environment = { stage: 'failed', detail: { error: 'git push: remote rejected' } }
  const automatic = { stage: 'intake', detail: { decision: 'retry', automatic: true } }

  it('says when a failure that passes by itself runs again', async () => {
    const id = await seed('failed', {}, [
      {
        stage: 'failed',
        detail: { quota: true, resetsAt: '3:39 AM', resumesAt: '2026-11-06T03:39:00.000Z' },
      },
    ])

    const [card] = await listTasks(getDb())

    expect(card).toMatchObject({ id, column: 'retrying', retryAt: '2026-11-06T03:40:00.000Z' })
  })

  it('hands an environment failure to a person once every automatic retry failed too', async () => {
    const id = await seed('failed', {}, [
      environment,
      automatic,
      environment,
      automatic,
      environment,
      automatic,
      environment,
    ])

    const [card] = await listTasks(getDb())

    expect(card).toMatchObject({ id, column: 'attention', retryable: null, retryAt: null })
  })

  it('counts the automatic retries again from zero after a person starts the task', async () => {
    await seed('failed', {}, [
      environment,
      automatic,
      environment,
      automatic,
      environment,
      automatic,
      environment,
      { stage: 'intake', detail: { decision: 'retry' } },
      environment,
    ])

    const [card] = await listTasks(getDb())

    expect(card).toMatchObject({ column: 'retrying', retryable: 'environment' })
  })
})

describe('the automatic retries after a send-back was withdrawn', () => {
  it('does not count the withdrawn send-back as a person starting the task', async () => {
    const automatic = { stage: 'intake', detail: { decision: 'retry', automatic: true } }
    const failure = { stage: 'failed', detail: { error: 'git push: remote rejected' } }
    await seed('failed', {}, [
      failure,
      automatic,
      failure,
      automatic,
      failure,
      automatic,
      failure,
      {
        stage: 'intake',
        detail: { decision: 'request_changes', note: 'x', decisionId: 1, withdrawn: true },
      },
      { stage: 'failed', detail: { ...failure.detail, withdrawnDecisionId: 1 } },
    ])

    const [card] = await listTasks(getDb())

    // Three automatic retries are the limit, and withdrawing did not give them back.
    expect(card.retryAt).toBeNull()
  })
})

describe('taskDetail', () => {
  it('returns the timeline, the evidence, the reviews, the questions and the decisions', async () => {
    const id = await seed('done', { headSha: 'abc' }, [
      { stage: 'sandbox' },
      { stage: 'build', detail: { harness: 'claude-code' } },
      { stage: 'done', detail: { costUsd: 0.1 } },
    ])
    await getDb().insert(evidence).values({
      taskId: id,
      name: 'test',
      command: 'npm test',
      sha: 'abc',
      exitCode: 0,
      timedOut: false,
      passed: true,
      output: 'ok',
      durationMs: 1200,
    })
    await getDb()
      .insert(review)
      .values({
        taskId: id,
        round: 1,
        sha: 'abc',
        reviewer: 'claude-code',
        verdict: 'approve',
        summary: 'fine',
        findings: [{ severity: 'minor', issue: 'nit' }],
      })
    await getDb().insert(question).values({
      taskId: id,
      body: 'A or B?',
      commentId: '1',
      snapshotId: 's',
      sessionId: 'x',
      harness: 'h',
      repoDir: '/r',
      baseSha: 'b',
      attempt: 1,
      costUsd: 0,
      answer: 'B',
      answeredBy: 'paulo',
    })
    await getDb().insert(decision).values({ taskId: id, kind: 'approve', sha: 'abc' })

    const detail = (await taskDetail(getDb(), id))!

    expect(detail.timeline.map((e) => e.stage)).toEqual(['sandbox', 'build', 'done'])
    expect(detail.timeline[1].detail).toEqual({ harness: 'claude-code' })
    expect(detail.evidence).toMatchObject([{ name: 'test', passed: true, durationMs: 1200 }])
    expect(detail.reviews).toMatchObject([{ verdict: 'approve', findings: [{ issue: 'nit' }] }])
    expect(detail.questions).toMatchObject([{ body: 'A or B?', answer: 'B', answeredBy: 'paulo' }])
    expect(detail.decisions).toMatchObject([{ kind: 'approve', sha: 'abc' }])
    expect(detail.task.approved).toBe(true)
  })

  it('is nothing for a task that does not exist', async () => {
    expect(await taskDetail(getDb(), 999)).toBeUndefined()
  })
})

describe('the coordinator on the panel', () => {
  it("lists a task's decisions newest first, filters by outcome, and gives the inbox the reason", async () => {
    const id = await seed('handoff', {}, [{ stage: 'handoff', detail: { reason: 'three' } }])
    const base = { taskId: id, action: 'send_back' as const, headSha: 'a' }
    await getDb()
      .insert(coordinatorAction)
      .values([
        {
          ...base,
          exceptionKind: 'stalled',
          outcome: 'applied',
          reason: 'first',
          at: new Date(Date.now() + 1000),
        },
        {
          ...base,
          exceptionKind: 'handoff',
          action: 'escalate',
          outcome: 'escalated',
          reason: 'second',
          at: new Date(Date.now() + 2000),
        },
      ])
    const detail = await taskDetail(getDb(), id)
    expect(detail?.coordinatorActions.map((a) => a.reason)).toEqual(['second', 'first'])
    const only = await coordinatorActions(getDb(), 'escalated')
    expect(only.actions.map((a) => a.reason)).toEqual(['second'])
    expect((await coordinatorActions(getDb())).actions).toHaveLength(2)
    const first = await coordinatorActions(getDb(), undefined, undefined, 1)
    expect(first.actions.map((a) => a.reason)).toEqual(['second'])
    expect(first.more).toBe(true)
    const next = await coordinatorActions(getDb(), undefined, first.actions[0].id, 1)
    expect(next.actions.map((a) => a.reason)).toEqual(['first'])
    expect(next.more).toBe(false)
    const items = await inbox(getDb())
    expect(items.find((i) => i.task.id === id)?.coordinatorReason).toBe('second')
  })

  it('gives the inbox the escalation of a handoff that has no stage event', async () => {
    const id = await seed('handoff')
    await getDb().insert(coordinatorAction).values({
      taskId: id,
      exceptionKind: 'orphaned',
      headSha: 'none',
      action: 'escalate',
      outcome: 'escalated',
      reason: 'nothing recorded',
    })
    const items = await inbox(getDb())
    expect(items.find((i) => i.task.id === id)?.coordinatorReason).toBe('nothing recorded')
  })

  it('does not give the inbox an escalation from before the task was resumed and failed again', async () => {
    const id = await seed('failed', {}, [{ stage: 'handoff' }])
    await getDb()
      .insert(coordinatorAction)
      .values({
        taskId: id,
        exceptionKind: 'handoff',
        headSha: 'a',
        action: 'escalate',
        outcome: 'escalated',
        reason: 'old reason',
        at: new Date(Date.now() - 60_000),
      })
    await getDb()
      .insert(stageEvent)
      .values({ taskId: id, stage: 'failed', detail: { error: 'boom' }, at: new Date() })
    const items = await inbox(getDb())
    expect(items.find((i) => i.task.id === id)?.coordinatorReason).toBeNull()
  })
})

describe('inbox', () => {
  it('keeps a failed check actionable and omits integrated work from pending reviews', async () => {
    await seed('done', { headSha: 'tested', mergedSha: 'merged' })
    const ready = await seed('done', { headSha: 'waiting' })
    const error = 'no pull request: "test" failed at abc123d'
    const failed = await seed('failed', {}, [{ stage: 'failed', detail: { error } }])

    const items = await inbox(getDb())

    expect(items).toHaveLength(2)
    expect(items).toContainEqual(
      expect.objectContaining({ kind: 'review', task: expect.objectContaining({ id: ready }) }),
    )
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: 'failed',
        task: expect.objectContaining({ id: failed }),
        summary: error,
      }),
    )
  })

  it('lists what waits for a person, with why, oldest first, and leaves the rest out', async () => {
    await seed('build', {}, [{ stage: 'build' }])
    const failed = await seed('failed', {}, [
      { stage: 'failed', detail: { error: 'the codex quota ran out', quota: true } },
    ])
    await new Promise((r) => setTimeout(r, 5))
    const asking = await seed('waiting', {}, [
      { stage: 'waiting', detail: { question: 'A or B?' } },
    ])
    await new Promise((r) => setTimeout(r, 5))
    const handed = await seed('handoff', {}, [
      { stage: 'handoff', detail: { reason: 'three attempts' } },
    ])
    await new Promise((r) => setTimeout(r, 5))
    const ready = await seed('done', { headSha: 'abc' }, [{ stage: 'done' }])
    const approved = await seed('done', { headSha: 'def' }, [{ stage: 'done' }])
    await getDb().insert(decision).values({ taskId: approved, kind: 'approve', sha: 'def' })

    const items = await inbox(getDb())

    expect(items.map((i) => [i.task.id, i.kind])).toEqual([
      [failed, 'failed'],
      [asking, 'question'],
      [handed, 'handoff'],
      [ready, 'review'],
    ])
    expect(items[0].summary).toBe('Out of quota. the codex quota ran out')
    expect(items[1].summary).toBe('A or B?')
  })

  it('gives the owner a queue no worker takes, until the supervisor resolves it (#1253)', async () => {
    const queued = await seed('intake')
    const since = new Date('2026-11-04T12:00:00Z')
    const idle =
      'no run started in any repository for 15 minutes: check that the workers are running'
    await getDb()
      .insert(finding)
      .values([
        {
          key: 'stalled:queue:paulo/app',
          kind: 'stalled',
          subject: 'queue',
          taskId: queued,
          ref: 'paulo/app',
          detail: `1 queued run of paulo/app, none started for 15 minutes: ${idle}`,
          firstSeenAt: since,
          lastSeenAt: since,
        },
        {
          key: 'stalled:queue:paulo/busy',
          kind: 'stalled',
          subject: 'queue',
          ref: 'paulo/busy',
          detail: '3 queued runs of paulo/busy, none started for 70 minutes: the runners are busy',
        },
        {
          key: 'stalled:queue:paulo/old',
          kind: 'stalled',
          subject: 'queue',
          ref: 'paulo/old',
          detail: `1 queued run of paulo/old, none started for 20 minutes: ${idle}`,
          resolvedAt: new Date(),
        },
      ])

    expect(await inboxQueueAlerts(getDb())).toEqual([
      {
        repository: 'paulo/app',
        taskId: queued,
        detail: `1 queued run of paulo/app, none started for 15 minutes: ${idle}`,
        since: since.toISOString(),
      },
    ])

    await getDb()
      .update(finding)
      .set({ resolvedAt: new Date() })
      .where(eq(finding.key, 'stalled:queue:paulo/app'))
    expect(await inboxQueueAlerts(getDb())).toEqual([])
  })

  it('leaves out an issue delivered as already resolved, which has no pull request to review', async () => {
    const resolved = await seed('done', { headSha: 'abc', resolvedSha: 'abc' }, [
      { stage: 'done', detail: { resolved: true, sha: 'abc' } },
    ])

    expect(await inbox(getDb())).toEqual([])
    const [card] = await listTasks(getDb())
    expect(card).toMatchObject({ id: resolved, column: 'resolved', resolved: true })
  })
})

describe('the Delivered column', () => {
  it('leaves out a task that finished with no change: no pull request, nothing merged', async () => {
    const unchanged = await seed('done', { headSha: 'abc', resolvedSha: 'abc' })

    const cards = await listTasks(getDb())

    expect(cards.filter((c) => c.column === 'review')).toEqual([])
    expect(cards.find((c) => c.id === unchanged)?.column).toBe('resolved')
  })

  it('leaves approved work that is not integrated yet to the Merge column, waiting for CI or not', async () => {
    const waiting = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc' })
    const refused = await seed('done', { headSha: 'def' })

    const cards = new Map((await listTasks(getDb())).map((c) => [c.id, c]))

    expect(cards.get(waiting)?.column).toBe('merge')
    expect(cards.get(refused)?.column).toBe('merge')
  })

  it('counts a task integrated and not released yet', async () => {
    const integrated = await seed('done', {
      headSha: 'abc',
      pullRequestUrl: 'https://github.com/paulo/app/pull/7',
      mergedSha: 'merged1',
    })

    const cards = await listTasks(getDb())

    expect(cards.filter((c) => c.column === 'review').map((c) => c.id)).toEqual([integrated])
  })
})

describe('actions', () => {
  const queued: { input: object; key: string }[] = []
  /** The `merge-task` jobs an approval queued in its transaction. */
  const merges: { input: object; key: string }[] = []
  const resumed: { input: object; key: string }[] = []
  const snapshotsDeleted: string[] = []
  let api = new FakeGithub()
  /** The branches the factory deleted on GitHub. */
  const deleted = () => api.answered('deleteBranch').map(([branch]) => branch)
  const deps = (): ActionDeps => ({
    db: getDb(),
    github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
    api,
    enqueueResume: async (input, key) => void resumed.push({ input, key }),
    deleteSnapshot: async (id) => void snapshotsDeleted.push(id),
    inTransaction: (work) =>
      getDb().transaction((tx) =>
        work(
          tx as never,
          async (input, key) => void queued.push({ input, key }),
          async (key) => {
            const at = queued.findIndex((job) => job.key === key)
            if (at >= 0) queued.splice(at, 1)
            return at >= 0
          },
          async (input, key) => void merges.push({ input, key }),
        ),
      ),
  })
  beforeEach(() => {
    queued.length = 0
    merges.length = 0
    api = new FakeGithub()
    resumed.length = 0
    snapshotsDeleted.length = 0
  })

  it('exposes a newly handed-over task in an empty inbox and approves its pushed commit', async () => {
    const db = getDb()
    expect(await inbox(db)).toEqual([])

    const reason = 'The owner needs to choose the welcome message.'
    const headSha = 'abc'
    const id = await seed(
      'handoff',
      { headSha, pullRequestUrl: 'https://github.com/paulo/app/pull/1' },
      [{ stage: 'handoff', detail: { reason } }],
    )

    const items = await inbox(db)
    expect(items).toMatchObject([
      { kind: 'handoff', summary: reason, task: { id, headSha, approved: false } },
    ])
    const selected = items[0].task.id
    expect(await approve(deps(), selected)).toMatchObject({ sha: headSha })
    expect(await taskDetail(db, selected)).toMatchObject({
      task: { approved: true },
      decisions: [{ kind: 'approve', sha: headSha }],
    })
  })

  it('approves the commit the pull request is at, and only a task that has one', async () => {
    const id = await seed('done', { headSha: 'abc' })
    expect(await approve(deps(), id)).toMatchObject({ sha: 'abc' })
    expect(await getDb().select().from(decision)).toMatchObject([{ kind: 'approve', sha: 'abc' }])

    const running = await seed('build')
    await expect(approve(deps(), running)).rejects.toThrow(ActionRefused)
    await expect(approve(deps(), 999)).rejects.toThrow(/does not exist/)
  })

  describe('approving a handed-over commit (#1685)', () => {
    const pullRequestUrl = 'https://github.com/paulo/app/pull/7'
    const handedOver = (detail: object = {}, fields: Partial<typeof task.$inferInsert> = {}) =>
      seed('handoff', { headSha: 'h1', pullRequestUrl, costUsd: 1.5, ...fields }, [
        {
          stage: 'handoff',
          detail: {
            branch: 'factory/77',
            sha: 'h1',
            reason: 'The reviews did not converge',
            cause: 'review_plateau',
            pullRequestUrl,
            attempts: 3,
            costUsd: 1.25,
            change: { files: 2, lines: 10 },
            ...detail,
          },
        },
      ])
    const stageOf = async (id: number) =>
      (await getDb().select({ stage: task.stage }).from(task).where(eq(task.id, id)))[0].stage
    const mergeEvents = (id: number) =>
      getDb()
        .select({ detail: stageEvent.detail })
        .from(stageEvent)
        .where(and(eq(stageEvent.taskId, id), eq(stageEvent.stage, 'merge')))

    it('enters merge for that commit, queues merge-task for it, and refuses a second approval', async () => {
      const id = await handedOver()
      const approved = await approve(deps(), id, 'h1')
      expect(approved).toMatchObject({ sha: 'h1' })

      expect(await stageOf(id)).toBe('merge')
      const [event, ...more] = await mergeEvents(id)
      expect(more).toEqual([])
      expect(event.detail).toMatchObject({
        branch: 'factory/77',
        sha: 'h1',
        attempts: 3,
        costUsd: 1.25,
        approvedBy: 'owner',
        issueTitle: expect.stringMatching(/^Issue \d+$/),
        title: expect.stringContaining('Issue'),
        change: { files: 2, lines: 10 },
      })
      expect(merges).toEqual([
        { input: { taskId: id, sha: 'h1' }, key: expect.stringMatching(/^merge-\d+$/) },
      ])
      expect(queued).toEqual([])
      expect(await getDb().select().from(decision).where(eq(decision.taskId, id))).toMatchObject([
        { id: approved.decisionId, kind: 'approve', sha: 'h1' },
      ])

      await expect(approve(deps(), id, 'h1')).rejects.toThrow(
        'the reviewer approved this work and the factory is merging it now: wait until it is delivered',
      )
      expect(merges).toHaveLength(1)
      expect(await mergeEvents(id)).toHaveLength(1)
    })

    it('refuses to approve a head that moved, naming both commits', async () => {
      const id = await handedOver()
      await expect(approve(deps(), id, 'h0')).rejects.toThrow(
        "the task's head moved from h0, the commit you saw, to h1: read it again before approving",
      )
      // A head that moved after the handoff is not the commit that was handed over.
      const moved = await handedOver({}, { headSha: 'h2' })
      await expect(approve(deps(), moved)).rejects.toThrow(
        "the commit handed over was h1, but the task's head is h2",
      )
      for (const task of [id, moved]) expect(await stageOf(task)).toBe('handoff')
      expect(merges).toEqual([])
      expect(await getDb().select().from(decision)).toEqual([])
    })

    it('refuses to approve work held for agent configuration (#1482)', async () => {
      const id = await handedOver({ cause: 'agent_configuration' })
      await expect(approve(deps(), id, 'h1')).rejects.toThrow(
        /never integrates on its own .*merge the pull request yourself/,
      )
      expect(await stageOf(id)).toBe('handoff')
      expect(merges).toEqual([])
      expect(await getDb().select().from(decision)).toEqual([])
    })

    it('refuses to approve a handoff whose change touches the quality gates', async () => {
      const id = await handedOver({}, { repository: 'getloopscale/loopfactory' })
      api
        .repo('getloopscale/loopfactory')
        .compare('workspace', 'h1', [{ path: '.github/workflows/ci.yml', status: 'modified' }])
      await expect(approve(deps(), id, 'h1')).rejects.toThrow(/never integrates on its own/)
      expect(await stageOf(id)).toBe('handoff')
      expect(merges).toEqual([])
    })
  })

  // Each case seeds a task in every stage, several times over: more than the default five seconds on a busy machine.
  describe(
    'what each action answers for a task it does not take, word for word',
    { timeout: 60_000 },
    () => {
      /** Runs `action` on a task in every stage and gives the refusal of each one that was refused. */
      async function refusals(
        fields: Partial<typeof task.$inferInsert>,
        action: (id: number) => Promise<unknown>,
      ) {
        const said: Record<string, string> = {}
        for (const stage of TASK_STAGES) {
          const id = await seed(stage, fields)
          const refusal = await action(id).then(
            () => undefined,
            (error: unknown) => error,
          )
          if (refusal === undefined) continue
          expect(refusal, stage).toBeInstanceOf(ActionRefused)
          said[stage] = (refusal as Error).message
        }
        return said
      }
      const inEvery = (stages: readonly string[], message: string) =>
        Object.fromEntries(stages.map((stage) => [stage, message]))
      const except = (...taken: string[]) => TASK_STAGES.filter((stage) => !taken.includes(stage))
      /** What a person is told while the factory merges approved work, whatever they asked. */
      const merging = {
        merge:
          'the reviewer approved this work and the factory is merging it now: wait until it is delivered',
      }

      it('approve', async () => {
        const no = 'only a task with a pull request can be approved'
        expect(await refusals({ headSha: 'abc' }, (id) => approve(deps(), id))).toEqual({
          ...inEvery(except('done', 'handoff'), no),
          ...merging,
        })
        expect(await refusals({}, (id) => approve(deps(), id))).toEqual({
          ...inEvery(TASK_STAGES, no),
          ...merging,
        })
      })

      it('request changes', async () => {
        const no = 'only a task with a pull request can be sent back'
        const integrated =
          'this work is already integrated, so there is no pull request to send back: open a new job for what should change'
        expect(await refusals({}, (id) => requestChanges(deps(), id, 'Rename it.'))).toEqual({
          ...inEvery(except('done', 'handoff', 'failed'), no),
          ...merging,
        })
        expect(
          await refusals({ mergedSha: 'm' }, (id) => requestChanges(deps(), id, 'Rename it.')),
        ).toEqual({
          ...inEvery(TASK_STAGES, no),
          ...merging,
          done: integrated,
          handoff: integrated,
          failed: integrated,
        })
      })

      it('retry, and retry from a finding', async () => {
        const no =
          'only a failed or handed-over task, or one whose pull request was never merged, can be retried'
        const settled = { ...inEvery(except('failed', 'handoff'), no), ...merging }
        expect(await refusals({}, (id) => retry(deps(), id))).toEqual({
          ...inEvery(except('failed', 'handoff', 'done'), no),
          ...merging,
        })
        expect(await refusals({ mergedSha: 'm' }, (id) => retry(deps(), id))).toEqual(settled)
        expect(await refusals({ resolvedSha: 'r' }, (id) => retry(deps(), id))).toEqual(settled)
        expect(
          await refusals({ mergedSha: 'm' }, (id) => retry(deps(), id, { fromFinding: true })),
        ).toEqual(inEvery(['waiting', 'done', 'released', 'cancelled'], no))
      })

      it('resolve another way', async () => {
        expect(
          await refusals({}, (id) =>
            resolveElsewhere(
              { ...deps(), api: { branchHead: async () => 'head1' } as never },
              id,
              'Fixed by hand.',
            ),
          ),
        ).toEqual({
          ...inEvery(
            except('failed', 'handoff'),
            'only a failed or handed-over task can be resolved another way',
          ),
          ...merging,
        })
      })

      it("the owner's cancel (#1732)", async () => {
        const working =
          'a task that is queued, running or waiting for an answer is cancelled by closing its issue or removing the factory label'
        const finished = 'this task is finished: there is nothing left to cancel'
        expect(await refusals({}, (id) => cancelTask(deps(), id, 'Not worth doing.'))).toEqual({
          ...inEvery(
            ['intake', 'sandbox', 'plan', 'build', 'push', 'verify', 'review', 'waiting'],
            working,
          ),
          merge: merging.merge,
          pr: merging.merge,
          done: finished,
          released: finished,
          cancelled: 'this task is already cancelled',
        })
      })

      it('run again on its own', async () => {
        const no =
          'only a failed task, or one whose pull request was never merged, runs again on its own'
        expect(await refusals({}, (id) => retryAutomatically(deps(), id))).toEqual(
          inEvery(except('failed', 'done'), no),
        )
        expect(
          await refusals({ resolvedSha: 'r' }, (id) => retryAutomatically(deps(), id)),
        ).toEqual(inEvery(except('failed'), no))
        // A failure after the merge: the work is integrated, so it is not run again (#797).
        expect(await refusals({ mergedSha: 'm' }, (id) => retryAutomatically(deps(), id))).toEqual({
          ...inEvery(except('failed'), no),
          failed:
            'this work is already integrated, so it does not run again on its own: open a new job for what should change',
        })
      })

      it('send back on its own', async () => {
        const no = 'only work that waits for the repository checks is sent back on its own'
        expect(
          await refusals({ awaitingCiSha: 'abc' }, (id) => sendBackAutomatically(deps(), id, 'n')),
        ).toEqual(inEvery(except('done'), no))
        expect(await refusals({}, (id) => sendBackAutomatically(deps(), id, 'n'))).toEqual(
          inEvery(TASK_STAGES, no),
        )
      })

      it('release', async () => {
        const unfinished = 'only a finished task with a pull request can be released'
        const released = 'this task was already released'
        const all = { ...inEvery(TASK_STAGES, unfinished), released, ...merging }
        const release = (id: number) => releaseTask(deps(), id, 'patch')
        expect(await refusals({}, release)).toEqual(all)
        expect(await refusals({ mergedSha: 'm' }, release)).toEqual(all)
        expect(await refusals({ headSha: 'abc' }, release)).toEqual({
          ...all,
          done: 'this work was not integrated: its pull request is still waiting to be merged into the integration branch, so it is not on the pre-release branch',
        })
        // Integrated work passes what the stage decides; the next refusal is about what was delivered.
        expect(await refusals({ headSha: 'abc', mergedSha: 'm' }, release)).toEqual({
          ...all,
          done: 'there is no pre-release for this work',
        })
      })
    },
  )

  it("sends work whose required checks failed back to its agent, on its branch, in nobody's name", async () => {
    const id = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc' })

    await sendBackAutomatically(deps(), id, 'CI failed: fix foo.test.ts')

    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row).toMatchObject({ stage: 'intake', awaitingCiSha: null })
    expect(await getDb().select().from(decision)).toEqual([])
    // The branch stays: the agent works on what it pushed.
    expect(deleted()).toEqual([])
    const [intake] = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, id))
    expect(intake.detail).toEqual({
      decision: 'request_changes',
      note: 'CI failed: fix foo.test.ts',
      automatic: true,
    })
    expect(queued).toEqual([
      {
        input: { taskId: id, feedback: 'CI failed: fix foo.test.ts' },
        key: `task-${id}-auto${intake.id}`,
      },
    ])
  })

  describe('a send-back that waives acceptance (#1684)', () => {
    async function planned() {
      const id = await seed('handoff', { headSha: 'abc' })
      await getDb()
        .insert(changePlan)
        .values({
          taskId: id,
          baseSha: 'base',
          harness: 'fake-agent',
          plan: {
            acceptance: [
              { id: 'A1', statement: 'it truncates', evidence: 'x' },
              { id: 'A17', statement: 'the CI workflow runs the tests', evidence: 'ci.yml' },
            ],
            files: [],
            order: [],
            risks: [],
            proof: [],
            outOfScope: [],
          },
        })
      return id
    }

    it('stores the waived ids of the plan with the send-back', async () => {
      const id = await planned()
      const { decisionId } = await requestChanges(deps(), id, 'Deliver without the workflow.', [
        'A17',
        ' A17 ',
      ])
      const [intake] = await getDb()
        .select()
        .from(stageEvent)
        .where(and(eq(stageEvent.taskId, id), eq(stageEvent.stage, 'intake')))
      expect(intake.detail).toMatchObject({ decisionId, waive: ['A17'] })
      expect(queued).toHaveLength(1)
    })

    it('refuses a waiver of an id the plan does not have, naming it, and queues nothing', async () => {
      const id = await planned()
      await expect(
        requestChanges(deps(), id, 'Deliver without it.', ['A17', 'A99']),
      ).rejects.toThrow("the task's plan has no acceptance A99 to waive")
      expect(queued).toEqual([])
      expect(await getDb().select().from(decision).where(eq(decision.taskId, id))).toEqual([])
      const [row] = await getDb().select().from(task).where(eq(task.id, id))
      expect(row.stage).toBe('handoff')
      // A task without a plan has no id to waive.
      const bare = await seed('handoff', { headSha: 'abc' })
      await expect(requestChanges(deps(), bare, 'n', ['A1'])).rejects.toThrow(ActionRefused)
    })
  })

  describe('a send-back of work whose pull request waits for its checks (#1073)', () => {
    const PULL = 'https://github.com/paulo/app/pull/12'
    function autoMerged() {
      const repo = api.repo('paulo/app').prepare()
      repo.heads.set('factory/1', 'abc')
      return repo.pullRequest({
        number: 12,
        headRef: 'factory/1',
        baseRef: 'workspace',
        autoMerge: true,
        autoMergeSha: 'abc',
      })
    }

    it('turns auto-merge off before the run is queued', async () => {
      const pull = autoMerged()
      const id = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc', pullRequestUrl: PULL })
      api.before('disableAutoMerge', () => expect(queued).toEqual([]))

      await requestChanges(deps(), id, 'Rename it.')

      expect(pull).toMatchObject({ autoMerge: false, autoMergeSha: undefined })
      expect(api.answered('disableAutoMerge')).toEqual([[12]])
      expect(queued).toHaveLength(1)
      const [row] = await getDb().select().from(task).where(eq(task.id, id))
      expect(row).toMatchObject({ stage: 'intake', awaitingCiSha: null })
    })

    it('leaves the task waiting and queues nothing when GitHub will not turn it off', async () => {
      const pull = autoMerged()
      const id = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc', pullRequestUrl: PULL })
      api.fail('disableAutoMerge', new Error('GitHub answered 502 changing paulo/app#12'))

      await expect(requestChanges(deps(), id, 'Rename it.')).rejects.toThrow(/502/)

      expect(pull.autoMerge).toBe(true)
      expect(queued).toEqual([])
      const [row] = await getDb().select().from(task).where(eq(task.id, id))
      expect(row).toMatchObject({ stage: 'done', awaitingCiSha: 'abc' })
      expect(await getDb().select().from(decision)).toEqual([])
    })

    it('refuses when GitHub already merged it', async () => {
      const pull = autoMerged()
      Object.assign(pull, { state: 'closed', merged: true, mergeCommitSha: 'm1', autoMerge: false })
      const id = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc', pullRequestUrl: PULL })

      await expect(requestChanges(deps(), id, 'Rename it.')).rejects.toThrow(/already integrated/)

      expect(queued).toEqual([])
      const [row] = await getDb().select().from(task).where(eq(task.id, id))
      expect(row).toMatchObject({ stage: 'done', awaitingCiSha: 'abc' })
    })
  })

  it('sends back on its own only work that waits for the repository checks', async () => {
    const id = await seed('done', { headSha: 'abc' })
    await expect(sendBackAutomatically(deps(), id, 'note')).rejects.toThrow(ActionRefused)
    expect(queued).toEqual([])
  })

  it('stops waiting for the repository checks when a person starts the task again', async () => {
    const id = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc' })

    await retry(deps(), id)

    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row).toMatchObject({ stage: 'intake', awaitingCiSha: null })
  })

  describe('changes while the builder waits', () => {
    const answers = () => ({ db: getDb(), inTransaction, answerTtlMs: 60_000 })
    const jobs = async () => (await getPool().query('select name, input from loopzero_jobs')).rows
    beforeEach(async () => {
      await getPool().query('truncate table loopzero_jobs')
    })

    async function ask(taskId: number, origin: 'agent' | 'readiness' = 'agent', attempt = 2) {
      const [q] = await getDb()
        .insert(question)
        .values({
          taskId,
          origin,
          body: 'Should the test pass?',
          commentId: '1',
          snapshotId: 'saved',
          sessionId: 'builder',
          harness: 'codex',
          repoDir: '/r',
          baseSha: 'base',
          attempt,
          costUsd: 0,
        })
        .returning({ id: question.id })
      return q.id
    }

    async function check(taskId: number, sha = 'abc', passed = false) {
      await getDb()
        .insert(evidence)
        .values({
          taskId,
          sha,
          name: 'test',
          command: 'npm test',
          exitCode: passed ? 0 : 1,
          timedOut: false,
          passed,
          output: '',
          durationMs: 100,
        })
    }

    async function expectResumeOnce(taskId: number, questionId: number, headSha: string | null) {
      expect((await taskDetail(getDb(), taskId))?.sendBackQuestionId).toBe(questionId)
      await expect(requestWaitingChanges(answers(), taskId, questionId, '   ')).rejects.toThrow(
        ActionRefused,
      )
      const { decisionId } = await requestWaitingChanges(
        answers(),
        taskId,
        questionId,
        '  Make it pass.  ',
      )
      await expect(requestWaitingChanges(answers(), taskId, questionId, 'Again')).rejects.toThrow(
        ActionRefused,
      )
      const detail = await taskDetail(getDb(), taskId)
      expect(detail?.sendBackQuestionId).toBeUndefined()
      expect(detail?.questions).toMatchObject([{ answer: 'Make it pass.', answeredBy: 'owner' }])
      expect(detail?.decisions).toMatchObject([
        { id: decisionId, kind: 'request_changes', note: 'Make it pass.', sha: headSha },
      ])
      expect(await jobs()).toEqual([{ name: 'resume-task', input: { taskId, questionId } }])
    }

    it('resumes a waiting builder with the requested changes exactly once', async () => {
      const taskId = await seed('waiting', { headSha: 'abc' })
      await check(taskId)
      await expectResumeOnce(taskId, await ask(taskId), 'abc')
    })

    it('resumes a first attempt before any push or checks', async () => {
      const taskId = await seed('waiting')
      await expectResumeOnce(taskId, await ask(taskId, 'agent', 1), null)
    })

    it('resumes when only an older commit has failed checks', async () => {
      const taskId = await seed('waiting', { headSha: 'abc' })
      await check(taskId, 'old')
      await expectResumeOnce(taskId, await ask(taskId), 'abc')
    })

    it('resumes after a passing rerun on the current head', async () => {
      const taskId = await seed('waiting', { headSha: 'abc' })
      await check(taskId)
      await check(taskId, 'abc', true)
      await expectResumeOnce(taskId, await ask(taskId), 'abc')
    })

    it('refuses stale and duplicate changes to a waiting question', async () => {
      const taskId = await seed('waiting', { headSha: 'abc' })
      await check(taskId)
      const previous = await ask(taskId)
      const latest = await ask(taskId)
      await expect(requestWaitingChanges(answers(), taskId, previous, 'Old')).rejects.toThrow(
        ActionRefused,
      )
      await getDb().update(question).set({ answer: 'From GitHub' }).where(eq(question.id, latest))
      await expect(requestWaitingChanges(answers(), taskId, latest, 'Late')).rejects.toThrow(
        ActionRefused,
      )
      // Once that answer's run stops, an ordinary send-back would start another run.
      await getDb().update(task).set({ stage: 'failed' }).where(eq(task.id, taskId))
      await expect(requestWaitingChanges(answers(), taskId, latest, 'Later')).rejects.toThrow(
        ActionRefused,
      )
      expect((await taskDetail(getDb(), taskId))?.questions).toMatchObject([
        { id: previous, answer: null },
        { id: latest, answer: 'From GitHub' },
      ])
      expect(await jobs()).toEqual([])
      expect(await getDb().select().from(decision)).toEqual([])
    })

    it('does not accept a change note for a readiness question', async () => {
      const taskId = await seed('waiting', { headSha: 'abc' })
      await check(taskId)
      await ask(taskId)
      const questionId = await ask(taskId, 'readiness')
      expect((await taskDetail(getDb(), taskId))?.sendBackQuestionId).toBeUndefined()
      await expect(requestWaitingChanges(answers(), taskId, questionId, 'Change')).rejects.toThrow(
        ActionRefused,
      )
      expect(await jobs()).toEqual([])
      expect(await getDb().select().from(decision)).toEqual([])
      expect((await getDb().select().from(question)).every((q) => q.answer === null)).toBe(true)
    })
  })

  it('sends a pull request back with a note, starts a run, and refuses a second click', async () => {
    const id = await seed('done', { headSha: 'abc' })

    const result = await requestChanges(deps(), id, '  Rename the helper.  ')

    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row.stage).toBe('intake')
    expect(await getDb().select().from(decision)).toMatchObject([
      { kind: 'request_changes', note: 'Rename the helper.', sha: 'abc' },
    ])
    expect(queued).toEqual([
      {
        input: { taskId: id, decisionId: result.decisionId },
        key: `task-${id}-d${result.decisionId}`,
      },
    ])
    await expect(requestChanges(deps(), id, 'again')).rejects.toThrow(ActionRefused)
    expect(queued).toHaveLength(1)
  })

  it('withdraws a send-back that has not started, and then accepts another note', async () => {
    const id = await seed('failed', { headSha: 'abc' })
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'failed', detail: {} })
    await requestChanges(deps(), id, 'wrong note')
    expect(queued).toHaveLength(1)

    const withdrawn = await withdrawSendBack(deps(), id)

    expect(withdrawn.stage).toBe('failed')
    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row.stage).toBe('failed')
    expect(queued).toEqual([])
    const kinds = (await getDb().select().from(decision)).map((d) => d.kind)
    expect(kinds).toEqual(['request_changes', 'withdrawn'])

    await requestChanges(deps(), id, 'regenerate the docs')
    expect(queued).toHaveLength(1)
  })

  it('tells a run taken before the withdrawal that its send-back was withdrawn', async () => {
    const id = await seed('failed', { headSha: 'abc' })
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'failed', detail: {} })
    const wrong = await requestChanges(deps(), id, 'wrong note')
    expect(await sendBackWithdrawn(getDb(), id, wrong.decisionId!)).toBe(false)

    await withdrawSendBack(deps(), id)
    const right = await requestChanges(deps(), id, 'regenerate the docs')

    expect(await sendBackWithdrawn(getDb(), id, wrong.decisionId!)).toBe(true)
    expect(await sendBackWithdrawn(getDb(), id, right.decisionId!)).toBe(false)
  })

  it('gives back what the send-back cleared, and finds the decision of an older intake', async () => {
    const id = await seed('done', { headSha: 'abc', resolvedSha: 'abc', awaitingCiSha: 'abc' })
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'done', detail: {} })
    await requestChanges(deps(), id, 'note')

    await withdrawSendBack(deps(), id)

    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row).toMatchObject({ stage: 'done', resolvedSha: 'abc', awaitingCiSha: 'abc' })

    // An intake written before it kept what it cleared: what it gave up is read from the event it went back to.
    const legacy = async (stageDetail: Record<string, unknown>, sha: string | null) => {
      const old = await seed('done', { headSha: 'abc', resolvedSha: sha })
      await getDb().insert(stageEvent).values({ taskId: old, stage: 'done', detail: stageDetail })
      await requestChanges(deps(), old, 'note')
      await getDb()
        .update(stageEvent)
        .set({ detail: { decision: 'request_changes', note: 'note' } })
        .where(and(eq(stageEvent.taskId, old), eq(stageEvent.stage, 'intake')))
      return old
    }
    const resolved = await legacy({ resolved: true, sha: 'r1' }, 'r1')
    await withdrawSendBack(deps(), resolved)
    const [back] = await getDb().select().from(task).where(eq(task.id, resolved))
    expect(back).toMatchObject({ stage: 'done', resolvedSha: 'r1', awaitingCiSha: null })

    const plain = await legacy({}, null)
    await withdrawSendBack(deps(), plain)
    const [plainRow] = await getDb().select().from(task).where(eq(task.id, plain))
    expect(plainRow.stage).toBe('done')

    // A task that waited for checks goes back to waiting on its head; the cron reconciles it.
    const waiting = await legacy({ awaitingChecks: ['ci'] }, null)
    await withdrawSendBack(deps(), waiting)
    const [waited] = await getDb().select().from(task).where(eq(task.id, waiting))
    expect(waited).toMatchObject({ stage: 'done', awaitingCiSha: 'abc' })

    // One whose wait finished since (the merge is recorded) does not wait again: that would finish it twice.
    const finished = await legacy({ awaitingChecks: ['ci'] }, null)
    await getDb().update(task).set({ mergedSha: 'm1' }).where(eq(task.id, finished))
    await withdrawSendBack(deps(), finished)
    const [over] = await getDb().select().from(task).where(eq(task.id, finished))
    expect(over).toMatchObject({ stage: 'done', awaitingCiSha: null, mergedSha: 'm1' })
  })

  it('refuses a send-back when the integration finished while it waited for the task lock', async () => {
    const id = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc' })
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'done', detail: {} })
    let sent: Promise<unknown> | undefined
    await getDb().transaction(async (tx) => {
      await tx.update(task).set({ awaitingCiSha: 'abc' }).where(eq(task.id, id))
      sent = requestChanges(deps(), id, 'note')
      await new Promise((r) => setTimeout(r, 200))
      // The integrate-after-ci cron claims the merge as `finish` does, while the send-back waits at the lock.
      await tx
        .update(task)
        .set({ mergedSha: 'm1', awaitingCiSha: null })
        .where(and(eq(task.id, id), eq(task.awaitingCiSha, 'abc')))
    })

    await expect(sent).rejects.toThrow(ActionRefused)

    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row).toMatchObject({ stage: 'done', mergedSha: 'm1', awaitingCiSha: null })
    const intakes = await getDb()
      .select()
      .from(stageEvent)
      .where(and(eq(stageEvent.taskId, id), eq(stageEvent.stage, 'intake')))
    expect(intakes).toEqual([])
    expect(queued).toEqual([])
  })

  it('keeps a change a cron made while the send-back waited for the task lock', async () => {
    const id = await seed('done', { headSha: 'abc', resolvedSha: 'abc', awaitingCiSha: 'abc' })
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'done', detail: {} })
    let sent: Promise<unknown> | undefined
    await getDb().transaction(async (tx) => {
      await tx.update(task).set({ awaitingCiSha: 'abc' }).where(eq(task.id, id))
      sent = requestChanges(deps(), id, 'note')
      await new Promise((r) => setTimeout(r, 200))
      // The integration finishes while the send-back is held at the lock.
      await tx.update(task).set({ awaitingCiSha: null }).where(eq(task.id, id))
    })
    await sent
    await withdrawSendBack(deps(), id)
    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row).toMatchObject({ stage: 'done', awaitingCiSha: null })
  })

  it('keeps the failure a withdrawn send-back came from, and runs again from the right work', async () => {
    const id = await seed('failed', { headSha: 'abc' })
    const at = new Date('2026-01-01T10:00:00Z')
    await getDb()
      .insert(stageEvent)
      .values({ taskId: id, stage: 'failed', detail: { reason: 'quota' }, at })
    await requestChanges(deps(), id, 'wrong note')
    await withdrawSendBack(deps(), id)

    const events = await getDb()
      .select()
      .from(stageEvent)
      .where(eq(stageEvent.taskId, id))
      .orderBy(asc(stageEvent.id))
    const last = events.at(-1)!
    expect(last).toMatchObject({ stage: 'failed', detail: { reason: 'quota' } })
    expect(last.at).toEqual(at)

    // A retry on its own no longer finds the withdrawn note.
    await retryAutomatically(deps(), id)
    expect(queued.at(-1)?.input).not.toHaveProperty('decisionId')
    expect(queued.at(-1)?.input).not.toHaveProperty('feedback')
  })

  it('keeps the integration error of a done task that was sent back and withdrawn', async () => {
    const id = await seed('done', { headSha: 'abc' })
    await getDb()
      .insert(stageEvent)
      .values({ taskId: id, stage: 'done', detail: { integrationError: 'conflict' } })
    await requestChanges(deps(), id, 'note')
    await withdrawSendBack(deps(), id)

    // In the order they were written: the withdrawal updates the intake, which moves its row in the table.
    const [last] = await getDb()
      .select()
      .from(stageEvent)
      .where(eq(stageEvent.taskId, id))
      .orderBy(desc(stageEvent.id))
      .limit(1)
    expect(last).toMatchObject({ stage: 'done', detail: { integrationError: 'conflict' } })
  })

  it('retries a run that only merged the base as a run that only merges the base, with no agent given the note', async () => {
    const id = await seed('failed', { headSha: 'abc' })
    await getDb()
      .insert(stageEvent)
      .values([
        {
          taskId: id,
          stage: 'intake',
          detail: {
            decision: 'request_changes',
            note: 'Merge workspace',
            automatic: true,
            mergeBase: true,
          },
        },
        { taskId: id, stage: 'review', detail: {} },
        { taskId: id, stage: 'failed', detail: { error: 'the worker that ran this job stopped' } },
      ])

    await retryAutomatically(deps(), id)

    expect(queued.at(-1)?.input).toEqual({ taskId: id, mergeBase: true })
    const [intake] = await getDb()
      .select()
      .from(stageEvent)
      .where(and(eq(stageEvent.taskId, id), eq(stageEvent.stage, 'intake')))
      .orderBy(desc(stageEvent.id))
      .limit(1)
    expect(intake!.detail).toMatchObject({ mergeBase: true })
  })

  it('retries on its own with the older legacy send-back after a newer one was withdrawn', async () => {
    const id = await seed('done', { headSha: 'abc' })
    const [older] = await getDb()
      .insert(decision)
      .values({ taskId: id, kind: 'request_changes', sha: 'abc', note: 'older' })
      .returning({ id: decision.id })
    await getDb()
      .insert(stageEvent)
      .values([
        { taskId: id, stage: 'intake', detail: { decision: 'request_changes', note: 'older' } },
        { taskId: id, stage: 'failed', detail: { error: 'git push: remote rejected' } },
      ])
    await getDb().update(task).set({ stage: 'failed' }).where(eq(task.id, id))
    await requestChanges(deps(), id, 'newer')
    await withdrawSendBack(deps(), id)

    await retryAutomatically(deps(), id)

    expect(queued.at(-1)?.input).toMatchObject({ taskId: id, decisionId: older.id })
  })

  it('keeps the attempts of the restored run after a withdrawal', async () => {
    const id = await seed('failed', { headSha: 'abc' })
    await getDb()
      .insert(stageEvent)
      .values([
        { taskId: id, stage: 'intake', detail: {} },
        { taskId: id, stage: 'verify', detail: {} },
        { taskId: id, stage: 'failed', detail: { error: 'x' } },
      ])
    await requestChanges(deps(), id, 'note')
    await withdrawSendBack(deps(), id)

    const [card] = await listTasks(getDb())
    expect(card.attempts).toBe(1)
  })

  it('refuses to withdraw when nothing waits, when it was automatic, or when its run was taken', async () => {
    const idle = await seed('done', { headSha: 'abc' })
    await expect(withdrawSendBack(deps(), idle)).rejects.toThrow(ActionRefused)

    const auto = await seed('done', { headSha: 'abc', awaitingCiSha: 'abc' })
    await getDb().insert(stageEvent).values({ taskId: auto, stage: 'done', detail: {} })
    await sendBackAutomatically(deps(), auto, 'CI failed')
    await expect(withdrawSendBack(deps(), auto)).rejects.toThrow(ActionRefused)

    const taken = await seed('done', { headSha: 'abc' })
    await getDb().insert(stageEvent).values({ taskId: taken, stage: 'done', detail: {} })
    await requestChanges(deps(), taken, 'note')
    queued.length = 0
    await expect(withdrawSendBack(deps(), taken)).rejects.toThrow(/already started/)
    const [row] = await getDb().select().from(task).where(eq(task.id, taken))
    expect(row.stage).toBe('intake')
  })

  it('no longer counts a task as resolved once a person sends it back', async () => {
    const id = await seed('done', { headSha: 'abc', resolvedSha: 'abc' })

    await requestChanges(deps(), id, 'Cut at a word boundary.')

    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row).toMatchObject({ stage: 'intake', resolvedSha: null })
  })

  it('refuses to send back work that is already integrated, and says to open a new job', async () => {
    const id = await seed('done', { headSha: 'abc', mergedSha: 'merged1' })
    await expect(requestChanges(deps(), id, 'Rename it.')).rejects.toThrow(
      /already integrated.*open a new job/,
    )
    expect(queued).toEqual([])
    expect((await getDb().select().from(task).where(eq(task.id, id)))[0].stage).toBe('done')
  })

  it('refuses an empty note, and a task that is not at a pull request', async () => {
    const id = await seed('done', { headSha: 'abc' })
    await expect(requestChanges(deps(), id, '   ')).rejects.toThrow(/say what should change/)
    const working = await seed('build')
    await expect(requestChanges(deps(), working, 'x')).rejects.toThrow(/pull request/)
    expect(queued).toEqual([])
  })

  it('sends back a run that failed, with the note, instead of only starting it over', async () => {
    const failed = await seed('failed', { headSha: 'abc' })

    const result = await requestChanges(deps(), failed, 'Answer: keep the narrow scope.')

    expect(result.decisionId).toBeGreaterThan(0)
    expect(queued).toHaveLength(1)
    expect(await getDb().select().from(decision)).toMatchObject([
      { kind: 'request_changes', note: 'Answer: keep the narrow scope.', sha: 'abc' },
    ])
    const [row] = await getDb().select().from(task).where(eq(task.id, failed))
    expect(row.stage).toBe('intake')
    expect(row.headSha).toBe('abc')
  })

  it('retries a failed or handed-over task from the start, after deleting its branch', async () => {
    const failed = await seed('failed', { issueNumber: 41 })
    const handed = await seed('handoff', { issueNumber: 42 })

    await retry(deps(), failed)
    await retry(deps(), handed)

    expect(deleted()).toEqual(['factory/41', 'factory/42'])
    expect(queued).toHaveLength(2)
    expect((await getDb().select().from(task).where(eq(task.id, failed)))[0].stage).toBe('intake')
    const decisions = await getDb().select().from(decision)
    expect(decisions.map((d) => d.kind)).toEqual(['retry', 'retry'])
  })

  it('delivers a failed or handed-over task a person resolved another way, at the integration head', async () => {
    api.repo('paulo/app').heads.set('workspace', 'head1')
    const heads = () => api.callsTo('branchHead').map(([branch]) => branch)
    const failed = await seed('failed')
    const handed = await seed('handoff')

    await resolveElsewhere(deps(), failed, '  Fixed by hand in #1389.  ')
    await resolveElsewhere(deps(), handed, 'Split into #12 and #13, both delivered.')

    expect(heads()).toEqual(['workspace', 'workspace'])
    const [row] = await getDb().select().from(task).where(eq(task.id, failed))
    expect(row).toMatchObject({ stage: 'done', resolvedSha: 'head1' })
    expect(await getDb().select().from(decision)).toMatchObject([
      { taskId: failed, kind: 'resolve', sha: 'head1', note: 'Fixed by hand in #1389.' },
      { taskId: handed, kind: 'resolve', sha: 'head1' },
    ])
    const [card] = (await listTasks(getDb())).filter((c) => c.id === failed)
    expect(card).toMatchObject({ column: 'resolved', resolved: true })
    expect(queued).toEqual([])
  })

  it('refuses to resolve without saying where, or a task that is not failed or handed over', async () => {
    const failed = await seed('failed')
    await expect(resolveElsewhere(deps(), failed, '  ')).rejects.toThrow(/say where/)
    for (const stage of ['build', 'done']) {
      const id = await seed(stage)
      await expect(resolveElsewhere(deps(), id, 'Fixed in #1.')).rejects.toThrow(ActionRefused)
    }
    expect(await getDb().select().from(decision)).toEqual([])
  })

  it('does not retry a task that is running, waiting, integrated or resolved another way', async () => {
    const tasks = [
      await seed('build'),
      await seed('waiting'),
      await seed('done', { mergedSha: 'merge1' }),
      await seed('done', { resolvedSha: 'head1' }),
    ]
    for (const id of tasks) {
      await expect(retry(deps(), id)).rejects.toThrow(ActionRefused)
    }
    expect(deleted()).toEqual([])
    expect(queued).toEqual([])
  })

  it('retries a done task whose pull request was never merged, as when it conflicts with the base', async () => {
    const id = await seed('done', { issueNumber: 61, headSha: 'abc' })

    await retry(deps(), id)

    expect(deleted()).toEqual(['factory/61'])
    expect(queued).toHaveLength(1)
    expect((await getDb().select().from(task).where(eq(task.id, id)))[0].stage).toBe('intake')
    expect((await getDb().select().from(decision)).map((d) => d.kind)).toEqual(['retry'])
  })

  it('starts again every task that failed for a reason that passes, and no other', async () => {
    const quota = await seed('failed', { issueNumber: 51 }, [
      { stage: 'failed', detail: { quota: true } },
    ])
    const outage = await seed('failed', { issueNumber: 52 }, [
      { stage: 'failed', detail: { error: 'GitHub answered 502' } },
    ])
    const work = await seed('failed', { issueNumber: 53 }, [
      { stage: 'failed', detail: { error: 'the tests failed' } },
    ])

    expect(await retryWaiting(deps())).toEqual({ started: 2, skipped: 0 })

    const stages = new Map((await getDb().select().from(task)).map((t) => [t.id, t.stage] as const))
    expect([stages.get(quota), stages.get(outage), stages.get(work)]).toEqual([
      'intake',
      'intake',
      'failed',
    ])
    expect(deleted().sort()).toEqual(['factory/51', 'factory/52'])
  })

  it('runs again on its own each task whose time came, oldest first and a few at a time', async () => {
    const past = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    const due = (issueNumber: number, minutes: number) =>
      seed('failed', { issueNumber }, [
        { stage: 'failed', detail: { quota: true, resumesAt: past(minutes) } },
      ])
    const newest = await due(71, 5)
    const oldest = await due(72, 50)
    const middle = await due(73, 20)
    const notYet = await seed('failed', { issueNumber: 74 }, [
      {
        stage: 'failed',
        detail: { quota: true, resumesAt: new Date(Date.now() + 3600_000).toISOString() },
      },
    ])
    const work = await seed('failed', { issueNumber: 75 }, [
      { stage: 'failed', detail: { error: 'the tests failed' } },
    ])

    expect(await runDueRetries(deps(), { limit: 2 })).toEqual({
      started: 2,
      skipped: 0,
      waiting: 0,
    })

    const stages = new Map((await getDb().select().from(task)).map((t) => [t.id, t.stage] as const))
    expect([oldest, middle, newest, notYet, work].map((id) => stages.get(id))).toEqual([
      'intake',
      'intake',
      'failed',
      'failed',
      'failed',
    ])
    expect(deleted().sort()).toEqual(['factory/72', 'factory/73'])
    // Nobody decided it: the run is marked as the factory's own, and no decision is made up for it.
    expect(await getDb().select().from(decision)).toEqual([])
    const intake = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, oldest))
    expect(intake.at(-1)?.detail).toMatchObject({ decision: 'retry', automatic: true })
    expect(queued.map((q) => q.input)).toEqual([{ taskId: oldest }, { taskId: middle }])
  })

  describe('a task blocked by an open issue', () => {
    const later = (minutes = 31) => new Date(Date.now() + minutes * 60_000)
    const blocked = (issueNumber: number) =>
      seed('failed', { issueNumber }, [
        {
          stage: 'failed',
          detail: { error: 'blocked by paulo/app#5', blockedBy: ['paulo/app#5'] },
        },
      ])
    /** Issues as GitHub has them: the task's own, which declares #5, and #5 itself. */
    const issues = (blocker: 'open' | 'closed' | 'unreadable') => ({
      ...deps(),
      fetchIssue: async (_repo: string, number: number) => {
        if (number === 5) {
          if (blocker === 'unreadable') throw new Error('GitHub answered 502 reading paulo/app#5')
          return { number, title: 'b', body: '', labels: [], state: blocker as 'open' | 'closed' }
        }
        return { number, title: 't', body: 'Blocked by #5', labels: [], state: 'open' as const }
      },
    })
    const failureOf = async (id: number) =>
      (await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, id))).at(-1)

    it('stays failed while its blocker is open, and its next check is half an hour after this one', async () => {
      const id = await blocked(81)
      const now = later()

      expect(await runDueRetries(issues('open'), { limit: 3, now })).toEqual({
        started: 0,
        skipped: 0,
        waiting: 1,
      })

      expect(queued).toEqual([])
      expect((await failureOf(id))?.detail).toMatchObject({
        blockedBy: ['paulo/app#5'],
        blockedCheckedAt: now.toISOString(),
      })
      const [card] = (await listTasks(getDb())).filter((c) => c.id === id)
      expect(card.stage).toBe('failed')
      expect(card.retryAt).toBe(new Date(now.getTime() + 30 * 60_000).toISOString())
    })

    it('rewrites the reason with the blockers still open, leaving out the ones that closed', async () => {
      const id = await seed('failed', { issueNumber: 86 }, [
        {
          stage: 'failed',
          detail: {
            error:
              'blocked by paulo/app#4, paulo/app#5, still open; the task runs again on its own once they are closed',
            blockedBy: ['paulo/app#4', 'paulo/app#5'],
          },
        },
      ])
      const reads = {
        ...deps(),
        fetchIssue: async (_repo: string, number: number) => {
          if (number === 4 || number === 5) {
            const state = number === 4 ? ('closed' as const) : ('open' as const)
            return { number, title: 'b', body: '', labels: [], state }
          }
          return {
            number,
            title: 't',
            body: 'Blocked by #4, #5',
            labels: [],
            state: 'open' as const,
          }
        },
      }

      await runDueRetries(reads, { limit: 3, now: later() })

      expect((await failureOf(id))?.detail).toMatchObject({
        error:
          'blocked by paulo/app#5, still open; the task runs again on its own once they are closed',
        blockedBy: ['paulo/app#5'],
      })
    })

    it('stays failed while a blocker it recorded is open, though its issue does not declare it', async () => {
      const id = await blocked(87)
      const reads = {
        ...deps(),
        fetchIssue: async (_repo: string, number: number) => ({
          number,
          title: 't',
          body: number === 5 ? '' : 'No blockers declared here.',
          labels: [],
          state: 'open' as const,
        }),
      }
      expect(await runDueRetries(reads, { limit: 3, now: later() })).toEqual({
        started: 0,
        skipped: 0,
        waiting: 1,
      })
      expect(queued).toEqual([])
      expect((await failureOf(id))?.detail).toMatchObject({ blockedBy: ['paulo/app#5'] })
    })

    describe('after a blocker of its repository was integrated', () => {
      const checked = new Date(Date.now() - 60_000)
      const recently = (issueNumber: number, blockedBy: string[]) =>
        seed('failed', { issueNumber }, [
          {
            stage: 'failed',
            detail: {
              error: `blocked by ${blockedBy.join(', ')}`,
              blockedBy,
              blockedCheckedAt: checked.toISOString(),
            },
          },
        ])
      const countingReads = (open: number[]) => {
        const reads: number[] = []
        return {
          reads,
          deps: {
            ...deps(),
            fetchIssue: async (_repo: string, number: number) => {
              reads.push(number)
              return {
                number,
                title: 't',
                body: '',
                labels: [],
                state: open.includes(number) ? ('open' as const) : ('closed' as const),
              }
            },
          },
        }
      }

      it('starts a recently checked task at once', async () => {
        await seed('done', { issueNumber: 5, mergedSha: 'm5' })
        const id = await recently(91, ['paulo/app#5'])
        const { deps: reads } = countingReads([])
        expect(await runDueRetries(reads, { limit: 3 })).toMatchObject({ started: 1 })
        expect(queued.map((q) => q.input)).toEqual([{ taskId: id }])
      })

      it('counts a blocker found resolved too', async () => {
        await seed('done', { issueNumber: 5, resolvedSha: 'r5' })
        await recently(92, ['paulo/app#5'])
        const { deps: reads } = countingReads([])
        expect(await runDueRetries(reads, { limit: 3 })).toMatchObject({ started: 1 })
      })

      it('keeps only the open blocker, and reads nothing on the next pass', async () => {
        await seed('done', { issueNumber: 5, mergedSha: 'm5' })
        const id = await recently(93, ['paulo/app#5', 'paulo/app#6'])
        const { deps: reads, reads: read } = countingReads([6])
        expect(await runDueRetries(reads, { limit: 3 })).toMatchObject({ started: 0, waiting: 1 })
        expect(queued).toEqual([])
        expect((await failureOf(id))?.detail).toMatchObject({ blockedBy: ['paulo/app#6'] })
        read.length = 0
        const next = new Date(Date.now() + 60_000)
        expect(await runDueRetries(reads, { limit: 3, now: next })).toMatchObject({ waiting: 0 })
        expect(read).toEqual([])
      })

      it('reads nothing for a recently checked task whose blockers are all open', async () => {
        await recently(94, ['paulo/app#6'])
        const { deps: reads, reads: read } = countingReads([6])
        expect(await runDueRetries(reads, { limit: 3 })).toEqual({
          started: 0,
          skipped: 0,
          waiting: 0,
        })
        expect(read).toEqual([])
      })

      it('ignores an integrated task of another repository', async () => {
        await seed('done', { issueNumber: 5, mergedSha: 'm5', repository: 'paulo/other' })
        await recently(95, ['paulo/other#5'])
        const { deps: reads, reads: read } = countingReads([])
        expect(await runDueRetries(reads, { limit: 3 })).toMatchObject({ started: 0 })
        expect(read).toEqual([])
      })
    })

    it('runs again once its blocker is closed', async () => {
      const id = await blocked(82)
      expect(await runDueRetries(issues('closed'), { limit: 3, now: later() })).toEqual({
        started: 1,
        skipped: 0,
        waiting: 0,
      })
      expect(queued.map((q) => q.input)).toEqual([{ taskId: id }])
    })

    it('leaves the starts of a pass to the tasks that can run', async () => {
      // Both have waited longer than the outage, so they come first in the pass.
      for (const id of [await blocked(83), await blocked(84)]) {
        await getDb()
          .update(stageEvent)
          .set({ at: new Date(Date.now() - 2 * 3600_000) })
          .where(eq(stageEvent.taskId, id))
      }
      const outage = await seed('failed', { issueNumber: 85 }, [
        { stage: 'failed', detail: { error: '403: team is blocked: spend_limit' } },
      ])
      expect(await runDueRetries(issues('open'), { limit: 1, now: later(24 * 60) })).toEqual({
        started: 1,
        skipped: 0,
        waiting: 2,
      })
      expect(queued.map((q) => q.input)).toEqual([{ taskId: outage }])
    })

    it('records nothing for a blocker it could not read, and goes on with the others', async () => {
      const id = await blocked(86)
      const outage = await seed('failed', { issueNumber: 87 }, [
        { stage: 'failed', detail: { error: '403: team is blocked: spend_limit' } },
      ])
      const before = (await failureOf(id))?.detail
      expect(await runDueRetries(issues('unreadable'), { limit: 3, now: later() })).toEqual({
        started: 1,
        skipped: 0,
        waiting: 1,
      })
      expect((await failureOf(id))?.detail).toEqual(before)
      expect(queued.map((q) => q.input)).toEqual([{ taskId: outage }])
    })
  })

  describe('an automatic retry after a sandbox outage', () => {
    const outage = { error: '403: team is blocked: spend_limit' }
    const later = () => ({ limit: 5, now: new Date(Date.now() + 24 * 3600_000) })
    /** A rework a person asked for, with its decision, that failed creating its sandbox. */
    async function reworkAtSandbox(issueNumber: number, intake: object | null = null) {
      const id = await seed('failed', { issueNumber, headSha: 'abc' })
      api.repo('paulo/app').heads.set(`factory/${issueNumber}`, 'abc')
      const [asked] = await getDb()
        .insert(decision)
        .values({ taskId: id, kind: 'request_changes', sha: 'abc', note: 'rename it' })
        .returning({ id: decision.id })
      await getDb()
        .insert(stageEvent)
        .values([
          {
            taskId: id,
            stage: 'intake',
            detail: intake ?? { decision: 'request_changes', note: 'rename it' },
          },
          { taskId: id, stage: 'sandbox' },
          { taskId: id, stage: 'failed', detail: outage },
        ])
      return { id, decisionId: asked.id }
    }
    /** What the job that was queued would run with, as the job reads it. */
    async function continuationOf(input: {
      decisionId?: number
      feedback?: string
      resume?: boolean
    }) {
      const [decided] = input.decisionId
        ? await getDb().select().from(decision).where(eq(decision.id, input.decisionId))
        : []
      return runContinuation(decided, input.feedback, input.resume)
    }
    const failAgain = async (id: number) => {
      await getDb()
        .insert(stageEvent)
        .values([
          { taskId: id, stage: 'sandbox' },
          { taskId: id, stage: 'failed', detail: outage },
        ])
      await getDb().update(task).set({ stage: 'failed' }).where(eq(task.id, id))
    }

    it('keeps the branch, the note and the head of a rework, even when its intake did not name the decision', async () => {
      const { id } = await reworkAtSandbox(91)
      expect(await runDueRetries(deps(), later())).toEqual({ started: 1, skipped: 0, waiting: 0 })
      expect(deleted()).toEqual([])
      // The branch the new run fetches is still at the commit the failed run started from.
      expect(api.repo('paulo/app').heads.get('factory/91')).toBe('abc')
      expect(await continuationOf(queued[0].input)).toEqual({ feedback: 'rename it' })
      const [row] = await getDb().select().from(task).where(eq(task.id, id))
      expect(row.headSha).toBe('abc')
    })

    it('keeps the source of the feedback when the work was sent back for failed checks', async () => {
      const { id } = await reworkAtSandbox(94, {
        decision: 'request_changes',
        note: 'the lint check failed',
        automatic: true,
      })
      await runDueRetries(deps(), later())
      expect(queued.map((q) => q.input)).toEqual([
        { taskId: id, feedback: 'the lint check failed' },
      ])
      expect(await continuationOf(queued[0].input)).toEqual({
        feedback: 'the lint check failed',
        fromChecks: true,
      })
    })

    it('starts a first run over when it never pushed', async () => {
      const id = await seed('failed', { issueNumber: 92 }, [
        { stage: 'intake', detail: { decision: 'retry', note: '' } },
        { stage: 'sandbox' },
        { stage: 'failed', detail: outage },
      ])
      await runDueRetries(deps(), later())
      expect(deleted()).toEqual(['factory/92'])
      expect(queued.map((q) => q.input)).toEqual([{ taskId: id }])
    })

    it('still limits the automatic retries of a first run that keeps failing at the sandbox', async () => {
      const id = await seed('failed', { issueNumber: 97 }, [
        { stage: 'intake', detail: { decision: 'retry', note: '' } },
        { stage: 'sandbox' },
        { stage: 'failed', detail: outage },
      ])
      let runs = 0
      for (; runs < 10; runs++) {
        const [card] = (await listTasks(getDb())).filter((c) => c.id === id)
        if (card.retryAt === null) break
        expect(await runDueRetries(deps(), later())).toEqual({ started: 1, skipped: 0, waiting: 0 })
        await failAgain(id)
      }
      expect(runs).toBeGreaterThan(0)
      expect(runs).toBeLessThan(10)
      expect(deleted()).toEqual(Array(runs).fill('factory/97'))
    })

    it('keeps the branch of a first run that pushed before the environment failed', async () => {
      const id = await seed('failed', { issueNumber: 95 }, [
        { stage: 'intake', detail: { decision: 'retry', note: '' } },
        { stage: 'push' },
        { stage: 'failed', detail: outage },
      ])
      api.repo('paulo/app').heads.set('factory/95', 'pushed')
      await runDueRetries(deps(), later())
      expect(deleted()).toEqual([])
      // Nobody asked for anything, so no feedback is made up: the job only continues the branch.
      expect(queued.map((q) => q.input)).toEqual([{ taskId: id, resume: true }])
      expect(await continuationOf(queued[0].input)).toEqual({ feedback: '', plain: true })
      expect(api.repo('paulo/app').heads.get('factory/95')).toBe('pushed')
    })

    it('does not count three sandbox failures of a rework as attempts', async () => {
      const { id } = await reworkAtSandbox(93)
      // The rework had reached verification twice before the sandbox failed renewing.
      await getDb()
        .insert(stageEvent)
        .values([
          { taskId: id, stage: 'verify' },
          { taskId: id, stage: 'verify' },
          { taskId: id, stage: 'sandbox' },
          { taskId: id, stage: 'failed', detail: outage },
        ])
      const before = async () => (await listTasks(getDb())).find((c) => c.id === id)!
      const attemptsBefore = (await before()).attempts
      expect(attemptsBefore).toBe(2)
      for (let i = 0; i < 4; i++) {
        expect(await runDueRetries(deps(), later())).toEqual({ started: 1, skipped: 0, waiting: 0 })
        await failAgain(id)
      }
      expect(deleted()).toEqual([])
      expect(queued).toHaveLength(4)
      // Every one of them still runs the person's decision.
      for (const q of queued)
        expect(await continuationOf(q.input)).toEqual({ feedback: 'rename it' })
      expect((await before()).retryAt).not.toBeNull()
      expect((await before()).attempts).toBe(attemptsBefore)
    })

    it('starts the attempts again when the rework that failed had run its agent', async () => {
      const { id } = await reworkAtSandbox(98)
      await getDb()
        .insert(stageEvent)
        .values([
          { taskId: id, stage: 'verify' },
          { taskId: id, stage: 'build' },
          { taskId: id, stage: 'failed', detail: outage },
        ])
      await runDueRetries(deps(), later())
      await failAgain(id)
      const [card] = (await listTasks(getDb())).filter((c) => c.id === id)
      expect(card.attempts).toBe(0)
    })

    it('counts a rework whose agent ran and then failed', async () => {
      const { id } = await reworkAtSandbox(96)
      for (let i = 0; i < 3; i++) {
        await runDueRetries(deps(), later())
        await getDb()
          .insert(stageEvent)
          .values([
            { taskId: id, stage: 'build' },
            { taskId: id, stage: 'failed', detail: outage },
          ])
        await getDb().update(task).set({ stage: 'failed' }).where(eq(task.id, id))
      }
      const [card] = (await listTasks(getDb())).filter((c) => c.id === id)
      expect(card.retryAt).toBeNull()
    })
  })

  it('runs again on its own a finished task whose pull request GitHub refused for a conflict with its base', async () => {
    const conflict = (issueNumber: number) =>
      seed(
        'done',
        { issueNumber, pullRequestUrl: `https://github.com/paulo/app/pull/${issueNumber}` },
        [
          {
            stage: 'done',
            detail: {
              integrationError: `GitHub answered 405 merging paulo/app#${issueNumber}: {"message":"Pull Request has merge conflicts"}`,
            },
          },
        ],
      )
    const conflicted = await conflict(81)
    const integrated = await seed('done', { issueNumber: 82, mergedSha: 'abc' }, [
      { stage: 'done', detail: {} },
    ])
    const refusedOtherwise = await seed('done', { issueNumber: 83 }, [
      {
        stage: 'done',
        detail: {
          integrationError:
            'GitHub answered 405 merging paulo/app#83: {"message":"Required status check is expected"}',
        },
      },
    ])
    const exhausted = await seed('done', { issueNumber: 84 }, [
      { stage: 'intake', detail: { decision: 'retry', automatic: true } },
      { stage: 'intake', detail: { decision: 'retry', automatic: true } },
      { stage: 'intake', detail: { decision: 'retry', automatic: true } },
      {
        stage: 'done',
        detail: {
          integrationError:
            'GitHub answered 405 merging paulo/app#84: {"message":"Pull Request has merge conflicts"}',
        },
      },
    ])

    expect(await runConflictRetries(deps(), { limit: 5 })).toEqual({ started: 1, skipped: 0 })

    const stages = new Map((await getDb().select().from(task)).map((t) => [t.id, t.stage] as const))
    expect(
      [conflicted, integrated, refusedOtherwise, exhausted].map((id) => stages.get(id)),
    ).toEqual(['intake', 'done', 'done', 'done'])
    // The old branch goes first, which closes the refused pull request, so the new run does not collide with it.
    expect(deleted()).toEqual(['factory/81'])
    expect(await getDb().select().from(decision)).toEqual([])
    const intake = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, conflicted))
    expect(intake.at(-1)?.detail).toMatchObject({ decision: 'retry', automatic: true })
    expect(queued.map((q) => q.input)).toEqual([{ taskId: conflicted }])
  })

  it('starts no retry of an exhausted task after a send-back was withdrawn', async () => {
    const auto = { decision: 'retry', automatic: true }
    const withdrawn = { decision: 'request_changes', withdrawn: true }
    const conflictError =
      'GitHub answered 405 merging paulo/app#95: {"message":"Pull Request has merge conflicts"}'
    const conflicted = await seed('done', { issueNumber: 95 }, [
      { stage: 'intake', detail: auto },
      { stage: 'intake', detail: auto },
      { stage: 'intake', detail: auto },
      { stage: 'done', detail: { integrationError: conflictError } },
      { stage: 'intake', detail: withdrawn },
      { stage: 'done', detail: { integrationError: conflictError, withdrawnDecisionId: 1 } },
    ])
    const failed = { error: '403: team is blocked: spend_limit' }
    const exhausted = await seed('failed', { issueNumber: 96 }, [
      { stage: 'intake', detail: auto },
      { stage: 'failed', detail: failed },
      { stage: 'intake', detail: auto },
      { stage: 'failed', detail: failed },
      { stage: 'intake', detail: auto },
      { stage: 'failed', detail: failed },
      { stage: 'intake', detail: withdrawn },
      { stage: 'failed', detail: { ...failed, withdrawnDecisionId: 1 } },
    ])

    const later = { limit: 5, now: new Date(Date.now() + 24 * 3600_000) }
    expect(await runConflictRetries(deps(), { limit: 5 })).toEqual({ started: 0, skipped: 0 })
    expect(await runDueRetries(deps(), later)).toEqual({ started: 0, skipped: 0, waiting: 0 })

    expect(queued).toEqual([])
    const stages = new Map((await getDb().select().from(task)).map((t) => [t.id, t.stage] as const))
    expect(stages.get(conflicted)).toBe('done')
    expect(stages.get(exhausted)).toBe('failed')
  })

  it('sends back on its own branch a finished task whose pull request conflicts with its base, to merge the base', async () => {
    const id = await seed(
      'done',
      {
        issueNumber: 85,
        headSha: 'approved1',
        pullRequestUrl: 'https://github.com/paulo/app/pull/85',
      },
      [
        {
          stage: 'done',
          detail: {
            integrationError:
              'GitHub answered 405 merging paulo/app#85: {"message":"Pull Request has merge conflicts"}',
          },
        },
      ],
    )
    api.repo('paulo/app').heads.set('factory/85', 'approved1')

    expect(await runConflictRetries(deps(), { limit: 5 })).toEqual({ started: 1, skipped: 0 })

    // The approved work stays where it is: the run merges the new base into it instead of starting over.
    expect(deleted()).toEqual([])
    expect((await getDb().select().from(task).where(eq(task.id, id)))[0].stage).toBe('intake')
    expect(await getDb().select().from(decision)).toEqual([])
    const intake = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, id))
    expect(intake.at(-1)?.detail).toMatchObject({
      decision: 'request_changes',
      automatic: true,
      mergeBase: true,
    })
    // A merge-only run (#227): the merge agent resolves the conflict, and no builder session starts.
    expect(queued).toEqual([{ input: { taskId: id, mergeBase: true }, key: expect.any(String) }])
    // The note stays on record as the reason, though no agent is given it.
    const note = (intake.at(-1)?.detail as { note: string }).note
    expect(note).toContain('git merge origin/workspace')
    expect(note).toMatch(/generated file/)
  })

  it('sends back on its own branch a waiting integration that conflicts with its base, and starts over only without the branch', async () => {
    const kept = await seed('done', {
      issueNumber: 86,
      headSha: 'approved1',
      awaitingCiSha: 'approved1',
    })
    api.repo('paulo/app').heads.set('factory/86', 'approved1')
    await sendBackConflictAutomatically(deps(), kept, 'workspace')
    expect(deleted()).toEqual([])
    const input = queued.at(-1)?.input as { taskId: number; feedback?: string }
    expect(input).toEqual({ taskId: kept, mergeBase: true })
    const [sent] = (await getDb()
      .select()
      .from(stageEvent)
      .where(eq(stageEvent.taskId, kept))
      .orderBy(desc(stageEvent.id))
      .limit(1)) as { detail: { note: string; mergeBase?: boolean } }[]
    expect(sent.detail).toMatchObject({ mergeBase: true, automatic: true })
    expect(sent.detail.note).toContain('git merge origin/workspace')

    const gone = await seed('done', {
      issueNumber: 87,
      headSha: 'approved2',
      awaitingCiSha: 'approved2',
    })
    await sendBackConflictAutomatically(deps(), gone, 'workspace')
    expect((queued.at(-1)?.input as { feedback?: string }).feedback).toBeUndefined()
    expect((await getDb().select().from(task).where(eq(task.id, gone)))[0].stage).toBe('intake')
  })

  it('starts no more conflicted tasks in one pass than the limit, the longest-waiting first', async () => {
    const conflict = (issueNumber: number) =>
      seed('done', { issueNumber }, [
        {
          stage: 'done',
          detail: {
            integrationError: 'GitHub answered 405: {"message":"Pull Request has merge conflicts"}',
          },
        },
      ])
    const first = await conflict(91)
    await conflict(92)

    expect(await runConflictRetries(deps(), { limit: 1 })).toEqual({ started: 1, skipped: 0 })
    expect(queued.map((q) => q.input)).toEqual([{ taskId: first }])
  })

  it('counts a task that moved on since the board was read, and starts the rest', async () => {
    const moved = await seed('failed', { issueNumber: 61 }, [
      { stage: 'failed', detail: { quota: true } },
    ])
    const waiting = await seed('failed', { issueNumber: 62 }, [
      { stage: 'failed', detail: { quota: true } },
    ])
    const racing: ActionDeps = {
      ...deps(),
      github: {
        installationToken: async () => {
          // Another click started the first task while this one was on its way.
          await getDb().update(task).set({ stage: 'build' }).where(eq(task.id, moved))
          return { token: 't', expiresAt: new Date() }
        },
      },
    }

    expect(await retryWaiting(racing)).toEqual({ started: 1, skipped: 1 })
    expect((await getDb().select().from(task).where(eq(task.id, waiting)))[0].stage).toBe('intake')
  })

  it('fails loudly when GitHub refuses, instead of counting the task as skipped', async () => {
    await seed('failed', { issueNumber: 71 }, [{ stage: 'failed', detail: { quota: true } }])
    api.fail('deleteBranch', new Error('GitHub answered 401'))

    await expect(retryWaiting(deps())).rejects.toThrow(/GitHub answered 401/)
    expect(queued).toEqual([])
  })
})

describe('stageStream', () => {
  async function readFrames(response: Response, until: (text: string) => boolean) {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline && !until(text)) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value)
    }
    await reader.cancel().catch(() => {})
    return text
  }

  it('sends the stage changes that happen after it connects, not the old ones', async () => {
    const id = await seed('build', {}, [{ stage: 'sandbox' }])
    const abort = new AbortController()
    const response = stageStream(getDb(), abort.signal, { intervalMs: 40, pingMs: 10_000 })
    expect(response.headers.get('content-type')).toBe('text/event-stream')

    const reading = readFrames(response, (t) => t.includes('"stage":"review"'))
    await new Promise((r) => setTimeout(r, 120))
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'review', detail: null })
    const text = await reading
    abort.abort()

    expect(text).toContain(': connected')
    expect(text).toContain(`data: {"type":"stage","taskId":${id},"stage":"review"`)
    expect(text).not.toContain('"stage":"sandbox"')
  })

  it("sends each step an agent takes after it connects, with the task's id, and not the old ones", async () => {
    const id = await seed('build')
    const step = (seq: number, content: string) => ({
      taskId: id,
      role: 'builder' as const,
      attempt: 1,
      seq,
      kind: 'message' as const,
      content,
    })
    await getDb().insert(agentEvent).values(step(1, 'old step'))
    const abort = new AbortController()
    const response = stageStream(getDb(), abort.signal, { intervalMs: 40, pingMs: 10_000 })

    const reading = readFrames(response, (t) => t.includes('new step'))
    await new Promise((r) => setTimeout(r, 120))
    await getDb().insert(agentEvent).values(step(2, 'new step'))
    const text = await reading
    abort.abort()

    expect(text).toContain(`"type":"agent","taskId":${id},"event":{"seq":2,"role":"builder"`)
    expect(text).not.toContain('old step')
  })

  it('pings when nothing happens, and stops when the client leaves', async () => {
    const abort = new AbortController()
    const response = stageStream(getDb(), abort.signal, { intervalMs: 20, pingMs: 60 })
    const text = await readFrames(response, (t) => t.includes(': ping'))
    abort.abort()
    expect(text).toContain(': ping')
  })
})

describe('deliveries on the panel', () => {
  it('shows the pre-release of the commit the task is at, and the release once there is one', async () => {
    const id = await seed('done', { headSha: 'sha-2' })
    const add = (kind: 'prerelease' | 'release', tag: string, sha: string, actor = 'factory') =>
      getDb()
        .insert(delivery)
        .values({ taskId: id, kind, tag, url: `https://x/${tag}`, sha, actor })
    await add('prerelease', 'pre/1-sha-1', 'sha-1')
    await add('prerelease', 'pre/1-sha-2', 'sha-2')

    let [card] = await listTasks(getDb())
    expect(card.preRelease).toEqual({ tag: 'pre/1-sha-2', url: 'https://x/pre/1-sha-2' })
    expect(card.release).toBeNull()

    await getDb().update(task).set({ headSha: 'sha-3' }).where(eq(task.id, id))
    ;[card] = await listTasks(getDb())
    expect(card.preRelease).toBeNull() // the commit it is at now was not delivered

    // Once the work is integrated its pre-release is a tag on the pre-release branch, at a commit of its
    // own, so it counts whatever commit the task is at.
    await getDb().update(task).set({ mergedSha: 'merged-1' }).where(eq(task.id, id))
    ;[card] = await listTasks(getDb())
    expect(card).toMatchObject({ integrated: true, preRelease: { tag: 'pre/1-sha-2' } })

    await getDb().update(task).set({ headSha: 'sha-2', stage: 'released' }).where(eq(task.id, id))
    await add('release', 'v0.1.0', 'merge1', 'human')
    ;[card] = await listTasks(getDb())
    expect(card).toMatchObject({ column: 'released', release: { tag: 'v0.1.0' } })

    const detail = (await taskDetail(getDb(), id))!
    expect(detail.deliveries.map((d) => [d.kind, d.tag, d.actor])).toEqual([
      ['prerelease', 'pre/1-sha-1', 'factory'],
      ['prerelease', 'pre/1-sha-2', 'factory'],
      ['release', 'v0.1.0', 'human'],
    ])
  })

  it('shows a release that waits for the release branch checks, then why it was refused, until one lands', async () => {
    const id = await seed('done', { headSha: 'abc', mergedSha: 'merged-1' })
    const [wait] = await getDb()
      .insert(releaseWait)
      .values({
        taskId: id,
        repository: 'paulo/app',
        pullRequestNumber: 381,
        pullRequestUrl: 'https://github.com/paulo/app/pull/381',
        sha: 'dev1234',
        releaseBranch: 'main',
        bump: 'minor',
        actor: 'human',
        changesets: false,
        checks: ['CI'],
      })
      .returning({ id: releaseWait.id })

    let [card] = await listTasks(getDb())
    expect(card.releaseWait).toEqual({
      status: 'waiting',
      pullRequestUrl: 'https://github.com/paulo/app/pull/381',
      checks: ['CI'],
      reason: null,
    })

    await getDb()
      .update(releaseWait)
      .set({ status: 'refused', detail: 'the required check of main failed' })
      .where(eq(releaseWait.id, wait.id))
    ;[card] = await listTasks(getDb())
    expect(card.releaseWait).toMatchObject({
      status: 'refused',
      reason: 'the required check of main failed',
    })

    // Released another way since: the refusal is history, not something to act on.
    await getDb().update(task).set({ stage: 'released' }).where(eq(task.id, id))
    ;[card] = await listTasks(getDb())
    expect(card.releaseWait).toBeNull()

    await getDb().update(task).set({ stage: 'done' }).where(eq(task.id, id))
    await getDb().update(releaseWait).set({ status: 'merged' }).where(eq(releaseWait.id, wait.id))
    ;[card] = await listTasks(getDb())
    expect(card.releaseWait).toBeNull()
  })

  it('does not count a released task as waiting for a person', async () => {
    await seed('released', { headSha: 'abc' }, [{ stage: 'released' }])
    expect(await inbox(getDb())).toEqual([])
  })

  it('turns a refused release into a refusal the panel can show', async () => {
    const id = await seed('build')
    const deps = {
      db: getDb(),
      github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
      api: new FakeGithub(),
      inTransaction: async () => undefined as never,
      enqueueResume: async () => {},
      deleteSnapshot: async () => {},
    } as ActionDeps
    await expect(releaseTask(deps, id, 'patch')).rejects.toThrow(ActionRefused)
    await expect(releaseTask(deps, id, 'patch')).rejects.toThrow(/only a finished task/)
    await expect(releaseTask(deps, 999, 'patch')).rejects.toThrow(/does not exist/)
  })
})

describe('a red default branch on the panel', () => {
  const noDeps = () =>
    ({
      db: getDb(),
      github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
      api: new FakeGithub(),
      inTransaction: async () => undefined as never,
      enqueueResume: async () => {},
      deleteSnapshot: async () => {},
    }) as ActionDeps

  async function red(over: Partial<typeof watch.$inferInsert> = {}) {
    const id = await seed('released', { headSha: 'abc' }, [{ stage: 'released' }])
    const [w] = await getDb()
      .insert(watch)
      .values({
        taskId: id,
        repository: 'paulo/app',
        sha: 'merge1',
        pullRequestNumber: 3,
        tag: 'v0.1.0',
        status: 'red',
        revertUrl: 'https://github.com/paulo/app/pull/9',
        detail: 'failing: ci',
        endedAt: new Date(),
        ...over,
      })
      .returning({ id: watch.id })
    return { taskId: id, watchId: w.id }
  }

  it('flags the task, shows the watch, and puts it in the inbox with the revert', async () => {
    const { taskId } = await red()

    const [card] = await listTasks(getDb())
    expect(card.mainRed).toBe(true)
    const detail = (await taskDetail(getDb(), taskId))!
    expect(detail.watches).toMatchObject([
      {
        status: 'red',
        revertUrl: 'https://github.com/paulo/app/pull/9',
        acknowledged: false,
        tag: 'v0.1.0',
      },
    ])
    const items = await inbox(getDb())
    expect(items).toHaveLength(1)
    expect(items[0].kind).toBe('main_red')
    expect(items[0].summary).toContain('went red after v0.1.0')
    // Its state was never read from GitHub, so it is not called open (#1965).
    expect(items[0].summary).toContain('The revert pull request #9 was opened')
    expect(items[0].summary).toContain('failing: ci')
  })

  it('says there is no revert when GitHub would not open one', async () => {
    await red({ revertUrl: null, detail: 'failing: ci; no revert was opened: conflicts' })
    expect((await inbox(getDb()))[0].summary).toContain('No revert pull request could be opened.')
  })

  it('leaves the inbox when a person says they dealt with it, and only then', async () => {
    const { watchId } = await red()
    await acknowledgeWatch(noDeps(), watchId)

    expect(await inbox(getDb())).toEqual([])
    expect((await listTasks(getDb()))[0].mainRed).toBe(false)
    await expect(acknowledgeWatch(noDeps(), watchId)).rejects.toThrow(ActionRefused)
  })

  it('has nothing to acknowledge on a green, silent or watching one, or on one that is not there', async () => {
    for (const status of ['green', 'silent', 'watching'] as const) {
      const { watchId } = await red({ status, revertUrl: null })
      await expect(acknowledgeWatch(noDeps(), watchId)).rejects.toThrow(/no red default branch/)
    }
    await expect(acknowledgeWatch(noDeps(), 999)).rejects.toThrow(ActionRefused)
    expect(await inbox(getDb())).toEqual([])
  })
})

describe('health', () => {
  const NOW = new Date('2026-11-04T12:00:00Z')
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000)

  async function run(taskId: number, over: Partial<typeof agentRun.$inferInsert> = {}) {
    await getDb()
      .insert(agentRun)
      .values({
        taskId,
        role: 'builder',
        harness: 'claude-code',
        attempt: 1,
        costUsd: 0.1,
        durationMs: 1000,
        ok: true,
        at: hoursAgo(1),
        ...over,
      })
  }

  it('tells the cost over time and per agent and role, counting an agent with no cost as runs', async () => {
    const id = await seed('done', { costUsd: 0.5 })
    await run(id, { costUsd: 0.2, at: hoursAgo(2) })
    await run(id, { role: 'reviewer', costUsd: 0.05, at: hoursAgo(3), durationMs: 3000 })
    await run(id, { costUsd: 0.4, at: hoursAgo(24 * 3) })
    await run(id, { costUsd: 1, at: hoursAgo(24 * 20) })
    await run(id, { harness: 'codex', costUsd: null, ok: false, quota: true, at: hoursAgo(1) })
    await run(id, { harness: 'codex', costUsd: null, ok: true, at: hoursAgo(1) })

    const report = await health(getDb(), NOW)

    expect(report.cost.last24HoursUsd).toBeCloseTo(0.25)
    expect(report.cost.last7DaysUsd).toBeCloseTo(0.65)
    expect(report.cost.totalUsd).toBeCloseTo(1.65)
    expect(report.cost.groups).toEqual([
      {
        harness: 'claude-code',
        role: 'builder',
        runs: 3,
        reportedRuns: 3,
        costUsd: expect.closeTo(1.6),
        avgDurationMs: 1000,
        failed: 0,
        quota: 0,
      },
      {
        harness: 'claude-code',
        role: 'reviewer',
        runs: 1,
        reportedRuns: 1,
        costUsd: expect.closeTo(0.05),
        avgDurationMs: 3000,
        failed: 0,
        quota: 0,
      },
      {
        harness: 'codex',
        role: 'builder',
        runs: 2,
        reportedRuns: 0,
        costUsd: 0,
        avgDurationMs: 1000,
        failed: 0,
        quota: 1,
      },
    ])
  })

  it('averages what a task costs over the tasks that cost anything', async () => {
    await seed('done', { costUsd: 0.3 })
    await seed('done', { costUsd: 0.1 })
    await seed('intake', { costUsd: 0 })
    const { cost } = await health(getDb(), NOW)
    expect(cost.tasks).toBe(2)
    expect(cost.avgPerTaskUsd).toBeCloseTo(0.2)
  })

  it('lists the production deploys and the releases not deployed, newest first (#1188)', async () => {
    await getPool().query('truncate table self_deploy_attempt restart identity')
    const before = 'a'.repeat(40)
    await getDb()
      .insert(selfDeployAttempt)
      .values([
        {
          tag: 'v0.30.0',
          mode: 'auto',
          outcome: 'blocked',
          reason: 'the release check round of v0.30.0 ended found, not passed',
          commitBefore: before,
          commitTarget: 'c'.repeat(40),
          createdAt: hoursAgo(5),
          endedAt: hoursAgo(5),
        },
        {
          tag: 'v0.31.0',
          mode: 'auto',
          outcome: 'rolled_back',
          reason: 'production serves commit aaaaaaaaaaaa; production is back at aaaaaaaaaaaa',
          commitBefore: before,
          commitTarget: 'b'.repeat(40),
          commitAfter: before,
          migrated: false,
          createdAt: hoursAgo(2),
          endedAt: hoursAgo(1),
        },
      ])
    const { selfDeploys, servedCommit } = await health(getDb(), NOW)
    expect(servedCommit).toBe((await import('../factory/build-identity')).buildCommit())
    expect(selfDeploys).toEqual([
      {
        id: 2,
        tag: 'v0.31.0',
        mode: 'auto',
        outcome: 'rolled_back',
        reason: 'production serves commit aaaaaaaaaaaa; production is back at aaaaaaaaaaaa',
        commitBefore: before,
        commitTarget: 'b'.repeat(40),
        commitAfter: before,
        at: hoursAgo(2).toISOString(),
        endedAt: hoursAgo(1).toISOString(),
      },
      {
        id: 1,
        tag: 'v0.30.0',
        mode: 'auto',
        outcome: 'blocked',
        reason: 'the release check round of v0.30.0 ended found, not passed',
        commitBefore: before,
        commitTarget: 'c'.repeat(40),
        commitAfter: null,
        at: hoursAgo(5).toISOString(),
        endedAt: hoursAgo(5).toISOString(),
      },
    ])
  })

  it('is all zeros, not an error, when nothing has run', async () => {
    const { cost, findings } = await health(getDb(), NOW)
    expect(cost).toEqual({
      last24HoursUsd: 0,
      last7DaysUsd: 0,
      totalUsd: 0,
      tasks: 0,
      avgPerTaskUsd: 0,
      groups: [],
    })
    expect(findings).toEqual([])
  })

  it('lists the open findings, oldest first, with the task they are about, and not the resolved ones', async () => {
    const id = await seed('build', { issueTitle: 'Stuck one' as never })
    const add = (key: string, over: Partial<typeof finding.$inferInsert>) =>
      getDb()
        .insert(finding)
        .values({ key, kind: 'stalled', subject: 'run', detail: key, taskId: id, ...over })
    await add('b', { firstSeenAt: hoursAgo(1) })
    await add('a', { firstSeenAt: hoursAgo(5) })
    await add('gone', { resolvedAt: hoursAgo(1) })
    await add('snap', { kind: 'orphaned', subject: 'snapshot', taskId: null, ref: 'snap-1' })

    const { findings } = await health(getDb(), NOW)

    expect(findings.map((f) => f.detail)).toEqual(['a', 'b', 'snap'])
    expect(findings.find((f) => f.detail === 'a')?.taskTitle).toBeTruthy()
    expect(findings.find((f) => f.detail === 'snap')).toMatchObject({
      taskId: null,
      taskTitle: null,
      ref: 'snap-1',
    })
  })

  it('shows the executions of a task on its detail', async () => {
    const id = await seed('done')
    await run(id)
    await run(id, { role: 'reviewer', harness: 'codex', costUsd: null })
    expect(
      (await taskDetail(getDb(), id))!.runs.map((r) => [r.role, r.harness, r.costUsd]),
    ).toEqual([
      ['builder', 'claude-code', 0.1],
      ['reviewer', 'codex', null],
    ])
  })
})

describe('resolving a finding', () => {
  const resumed: { input: object; key: string }[] = []
  const snapshotsDeleted: string[] = []
  const queued: object[] = []
  let api = new FakeGithub()
  const deleted = () => api.answered('deleteBranch').map(([branch]) => branch)
  const deps = (): ActionDeps => ({
    db: getDb(),
    github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
    api,
    enqueueResume: async (input, key) => void resumed.push({ input, key }),
    deleteSnapshot: async (id) => void snapshotsDeleted.push(id),
    inTransaction: (work) =>
      getDb().transaction((tx) => work(tx as never, async (input) => void queued.push(input))),
  })
  beforeEach(() => {
    resumed.length = 0
    snapshotsDeleted.length = 0
    queued.length = 0
    api = new FakeGithub()
  })

  const open = async (over: Partial<typeof finding.$inferInsert>) => {
    const [f] = await getDb()
      .insert(finding)
      .values({ key: `k-${Math.random()}`, kind: 'stalled', subject: 'run', detail: 'd', ...over })
      .returning({ id: finding.id })
    return f.id
  }
  const isOpen = async (id: number) =>
    (await getDb().select().from(finding).where(eq(finding.id, id)))[0].resolvedAt === null

  it('retries a task whose run stalled, though it is in a working stage, and closes the finding', async () => {
    const taskId = await seed('build', { issueNumber: 31 })
    const id = await open({ taskId, subject: 'run' })

    await resolveFinding(deps(), id, 'retry')

    expect((await getDb().select().from(task).where(eq(task.id, taskId)))[0].stage).toBe('intake')
    expect(deleted()).toEqual(['factory/31'])
    expect(queued).toHaveLength(1)
    expect(await isOpen(id)).toBe(false)
  })

  it('does not retry a working task on a plain retry, only when a finding says it is stuck', async () => {
    const taskId = await seed('build')
    await expect(retry(deps(), taskId)).rejects.toThrow(ActionRefused)
  })

  it('queues the resume again for an answer whose job was lost', async () => {
    const taskId = await seed('waiting')
    const [q] = await getDb()
      .insert(question)
      .values({
        taskId,
        body: 'q',
        commentId: '1',
        snapshotId: 's',
        sessionId: 'x',
        harness: 'h',
        repoDir: '/r',
        baseSha: 'b',
        attempt: 1,
        costUsd: 0,
        answer: 'B',
        answeredBy: 'paulo',
      })
      .returning({ id: question.id })
    const id = await open({ taskId, kind: 'orphaned', subject: 'answer_resume', ref: String(q.id) })

    await resolveFinding(deps(), id, 'resume')

    expect(resumed).toHaveLength(1)
    expect(resumed[0].input).toEqual({ taskId, questionId: q.id })
    expect(resumed[0].key).toMatch(new RegExp(`^resume-${q.id}-again-`))
    expect(await isOpen(id)).toBe(false)
  })

  it('deletes the snapshot a finding names, and no other', async () => {
    const id = await open({ kind: 'orphaned', subject: 'snapshot', ref: 'snap-orphan' })
    await resolveFinding(deps(), id, 'delete_snapshot')
    expect(snapshotsDeleted).toEqual(['snap-orphan'])
    expect(await isOpen(id)).toBe(false)
  })

  it('turns a stuck revert into a red one that says to look at the repository', async () => {
    const taskId = await seed('released')
    const [w] = await getDb()
      .insert(watch)
      .values({
        taskId,
        repository: 'paulo/app',
        sha: 'm',
        pullRequestNumber: 1,
        status: 'reverting',
      })
      .returning({ id: watch.id })
    const id = await open({ taskId, kind: 'orphaned', subject: 'revert', ref: String(w.id) })

    await resolveFinding(deps(), id, 'mark_revert_unknown')

    const [stored] = await getDb().select().from(watch).where(eq(watch.id, w.id))
    expect(stored.status).toBe('red')
    expect(stored.detail).toContain('check the repository for a revert pull request')
    const items = await inbox(getDb())
    expect(items[0].kind).toBe('main_red')
  })

  it('refuses an action the finding does not allow, a finding that is closed, and one that is not there', async () => {
    const snap = await open({ kind: 'orphaned', subject: 'snapshot', ref: 'snap-1' })
    for (const action of ['retry', 'resume', 'mark_revert_unknown'] as FindingAction[]) {
      await expect(resolveFinding(deps(), snap, action)).rejects.toThrow(
        /is not something to do about a snapshot/,
      )
    }
    const closed = await open({
      kind: 'orphaned',
      subject: 'snapshot',
      ref: 's',
      resolvedAt: new Date(),
    })
    await expect(resolveFinding(deps(), closed, 'delete_snapshot')).rejects.toThrow(/not open/)
    await expect(resolveFinding(deps(), 999, 'retry')).rejects.toThrow(ActionRefused)
    expect(snapshotsDeleted).toEqual([])
    expect(await isOpen(snap)).toBe(true)
  })

  it('refuses to resume a question that has no answer or was already resumed', async () => {
    const taskId = await seed('waiting')
    const [q] = await getDb()
      .insert(question)
      .values({
        taskId,
        body: 'q',
        commentId: '1',
        snapshotId: 's',
        sessionId: 'x',
        harness: 'h',
        repoDir: '/r',
        baseSha: 'b',
        attempt: 1,
        costUsd: 0,
      })
      .returning({ id: question.id })
    const id = await open({ taskId, kind: 'orphaned', subject: 'answer_resume', ref: String(q.id) })
    await expect(resolveFinding(deps(), id, 'resume')).rejects.toThrow(/nothing to resume/)
    expect(resumed).toEqual([])
  })
})

describe('a long transcript', () => {
  it('of more than 5 thousand steps is read from where the client is, a page at a time', async () => {
    const id = await seed('build')
    const rows = Array.from({ length: 5_200 }, (_, i) => ({
      taskId: id,
      role: 'builder' as const,
      attempt: 1,
      seq: i + 1,
      kind: 'tool_result' as const,
      content: `line ${i + 1}`,
    }))
    for (let i = 0; i < rows.length; i += 1_000) {
      await getDb()
        .insert(agentEvent)
        .values(rows.slice(i, i + 1_000))
    }

    const after = await eventsOf(getDb(), id, { afterSeq: 5_190 })
    expect(after.map((e) => e.seq)).toEqual([
      5191, 5192, 5193, 5194, 5195, 5196, 5197, 5198, 5199, 5200,
    ])
    expect(await eventsOf(getDb(), id, { afterSeq: 0, limit: 3 })).toHaveLength(3)
  })

  it('keeps 30 days of steps and deletes the older ones', async () => {
    const id = await seed('done')
    const now = new Date('2026-11-07T12:00:00Z')
    const day = 86_400_000
    const at = (days: number) => new Date(now.getTime() - days * day)
    await getDb()
      .insert(agentEvent)
      .values([
        {
          taskId: id,
          role: 'builder',
          attempt: 1,
          seq: 1,
          kind: 'message',
          content: 'a',
          at: at(31),
        },
        {
          taskId: id,
          role: 'builder',
          attempt: 1,
          seq: 2,
          kind: 'message',
          content: 'b',
          at: at(29),
        },
      ])

    expect(await pruneTranscripts(getDb(), now)).toBe(1)
    expect((await eventsOf(getDb(), id)).map((e) => e.content)).toEqual(['b'])
  })
})
