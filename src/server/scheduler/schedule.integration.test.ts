import { asc, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createOutbox, createQueueClient } from 'loopzero/server/jobs'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, question, schedulerDecision, stageEvent, task } from '../db/schema'
import { FakeGithub } from '../../test/fake-github'
import { holdRepository, releaseHolds } from '../coordinator/queue-apply'
import { jobBackend } from '../factory/job-backend'
import { endPause, pauseOnRefusal } from '../factory/provider-pause-store'
import { inTransaction } from '../factory/resume-queue'
import { withdrawTask } from '../ingest/withdraw'
import { pollAnswers } from '../factory/waiting'
import runJob from '../jobs/run-task'
import { inbox } from '../panel/queries'
import { queueViews } from '../panel/queue-view'

import * as readinessWorker from './start-readiness'
import { alone, readinessOfHeldRun, schedule, type SchedulerDeps } from './schedule'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query(
    'truncate table loopzero_jobs, scheduler_decision, question, stage_event, task, ingress restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

const REPO = 'paulo/app'
const READY = '{"verdict":"ready","missing":"","question":""}'
const NOT_READY =
  '{"verdict":"needs_refinement","missing":"no acceptance criterion","question":"Which page shows the total?"}'

/** The order and the readiness judge in the same mode, as they were before each had its own. */
const AUTO = { order: 'auto', readiness: 'auto' } as const
const TRIAL = { order: 'trial', readiness: 'trial' } as const

let api = new FakeGithub()
/** What the fake judge was asked, and what it answers for an issue number (READY otherwise). */
const judge = { asked: [] as string[], answers: new Map<number, string>(), fails: '' }
/** What the fake drafter answers, and the bodies written to issues. */
const drafter = { asked: 0, answer: '', fails: '', writes: [] as string[] }

beforeEach(() => {
  api = new FakeGithub()
  Object.assign(judge, { asked: [], answers: new Map(), fails: '' })
  Object.assign(drafter, { asked: 0, answer: '', fails: '', writes: [] })
})

const deps = (): SchedulerDeps => ({
  db: getDb(),
  github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
  api,
  readIssue: (repo, number) => api.readIssue(repo, number),
  fetchIssue: (repo, number) => api.readIssue(repo, number),
  issues: {
    updateIssueBody: async (repo, token, number, body) => {
      drafter.writes.push(body)
      await api.updateIssueBody(repo, token, number, body)
    },
  },
  drafter: async () => {
    drafter.asked += 1
    if (drafter.fails) throw new Error(drafter.fails)
    return { response: drafter.answer, cost: 0.01 }
  },
  judge: async (message) => {
    judge.asked.push(message)
    if (judge.fails) throw new Error(judge.fails)
    const number = Number(/#(\d+):/.exec(message)?.[1])
    return { response: judge.answers.get(number) ?? READY, cost: 0.01 }
  },
})

let seeded = 0
/** A task for a new issue with these labels and body, in `stage`. Its issue number is returned with it. */
async function seed(
  over: { labels?: string[]; body?: string; stage?: string } = {},
): Promise<{ id: number; issue: number }> {
  const issue = ++seeded + 100
  api
    .repo(REPO)
    .issue(issue, { labels: over.labels ?? [], body: over.body ?? 'Done when: it works.' })
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `s-${seeded}`,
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
      repository: REPO,
      issueNumber: issue,
      issueTitle: `Issue ${issue}`,
      stage: (over.stage ?? 'intake') as never,
    })
    .returning({ id: task.id })
  return { id: t.id, issue }
}

/** Queues the task's run `minutes` ago (a negative number queues it for later). */
async function enqueue(
  taskId: number,
  minutes: number,
  over: { input?: object; lockedFor?: number; available?: string } = {},
) {
  await getPool().query(
    `insert into loopzero_jobs (id, name, input, available_at, created_at, locked_until)
     values ($1, 'run-task', $2, coalesce($4::timestamptz, now() - ($3 || ' minutes')::interval),
       now() - ($3 || ' minutes')::interval,
       case when $5::int is null then null else now() + ($5 || ' minutes')::interval end)`,
    [
      `job-${taskId}`,
      JSON.stringify({ taskId, ...over.input }),
      String(minutes),
      over.available ?? null,
      over.lockedFor ?? null,
    ],
  )
}

const jobs = async () =>
  (
    await getPool().query<{ id: string; available_at: string; input: object }>(
      'select id, available_at::text, input from loopzero_jobs order by id',
    )
  ).rows
const dequeue = async () => (await jobBackend().dequeue({ batchSize: 1 })).map((l) => l.jobId)
const decisions = () => getDb().select().from(schedulerDecision).orderBy(asc(schedulerDecision.id))
/** Closes the issue on GitHub's behalf: the delivery's transaction, which cancels the task (`withdrawTask`). */
const closeIssue = (issueNumber: number) =>
  getDb().transaction((tx) =>
    withdrawTask(
      tx as never,
      {
        kind: 'issue_closed',
        repository: REPO,
        issueNumber,
        actorLogin: 'paulo',
      } as never,
    ),
  )
/** What `work` settles to, or 'still waiting' once `ms` passed first. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | 'still waiting'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'still waiting'>((resolve) => {
    timer = setTimeout(() => resolve('still waiting'), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}
const stageOf = async (id: number) =>
  (await getDb().select({ stage: task.stage }).from(task).where(eq(task.id, id)))[0].stage

describe('the order and the readiness judge, each in its own mode', () => {
  it('orders the queue in auto while the judge only records: an issue judged not ready runs in its place', async () => {
    const vague = await seed({ body: 'Make it better.', labels: ['priority:1'] })
    const other = await seed()
    judge.answers.set(vague.issue, NOT_READY)
    await enqueue(other.id, 30)
    await enqueue(vague.id, 10)

    const result = await schedule(deps(), { order: 'auto', readiness: 'trial' })

    expect(result).toMatchObject({ judged: 2, asked: 0 })
    expect(await stageOf(vague.id)).toBe('intake')
    expect(api.callsTo('commentOnIssue')).toEqual([])
    expect(await dequeue()).toEqual([`job-${vague.id}`])
    const verdict = (await decisions()).find((d) => d.kind === 'readiness' && d.taskId === vague.id)
    expect(verdict).toMatchObject({ mode: 'trial', detail: { verdict: 'needs_refinement' } })
    expect((await decisions()).filter((d) => d.kind === 'order').map((d) => d.mode)).toEqual([
      'auto',
      'auto',
    ])
  })

  it('asks the judge nothing when readiness is off, and still orders the queue', async () => {
    const first = await seed({ labels: ['priority:1'] })
    const second = await seed()
    await enqueue(second.id, 30)
    await enqueue(first.id, 10)

    const result = await schedule(deps(), { order: 'auto', readiness: 'off' })

    expect(judge.asked).toEqual([])
    expect(result).toMatchObject({ judged: 0, asked: 0 })
    expect((await decisions()).some((d) => d.kind === 'readiness')).toBe(false)
    expect(await dequeue()).toEqual([`job-${first.id}`])
  })

  it('judges in auto while the order is off: the question goes out and the queue keeps its order', async () => {
    const vague = await seed({ body: 'Make it better.' })
    judge.answers.set(vague.issue, NOT_READY)
    await enqueue(vague.id, 30)

    const result = await schedule(deps(), { order: 'off', readiness: 'auto' })

    expect(result).toMatchObject({ judged: 1, asked: 1, recorded: 0 })
    expect(await stageOf(vague.id)).toBe('waiting')
    expect((await decisions()).some((d) => d.kind === 'order')).toBe(false)
  })
})

describe('the order of the queued runs in auto', () => {
  it('serves a priority:3 bug queued later before a priority:5 task queued first', async () => {
    const first = await seed({ labels: ['priority:5'] })
    const bug = await seed({ labels: ['priority:3', 'bug'] })
    await enqueue(first.id, 30)
    await enqueue(bug.id, 10)
    const before = (await jobs()).map((j) => j.available_at).sort()

    const result = await schedule(deps(), AUTO)

    expect(result.moved).toBe(2)
    expect((await jobs()).map((j) => j.available_at).sort()).toEqual(before)
    expect(await dequeue()).toEqual([`job-${bug.id}`])
    expect(await dequeue()).toEqual([`job-${first.id}`])
  })

  it('serves first the task three queued issues are blocked by', async () => {
    const older = await seed({ labels: ['priority:2'] })
    const blocking = await seed({ labels: ['priority:2'] })
    await enqueue(older.id, 50)
    await enqueue(blocking.id, 40)
    for (const minutes of [30, 20, 10]) {
      const waiting = await seed({ body: `Blocked by #${blocking.issue}` })
      await enqueue(waiting.id, minutes)
    }

    await schedule(deps(), AUTO)

    expect(await dequeue()).toEqual([`job-${blocking.id}`])
    const [row] = (await decisions()).filter((d) => d.kind === 'order' && d.taskId === blocking.id)
    expect(row.detail).toMatchObject({ position: 1, unblocks: 3, moved: true, applied: true })
  })

  it('never moves a held, locked, future or not-intake job, nor a job of an issue it could not read', async () => {
    const low = await seed()
    const top = await seed({ labels: ['priority:1'] })
    const held = await seed({ labels: ['priority:1'] })
    const locked = await seed({ labels: ['priority:1'] })
    const later = await seed({ labels: ['priority:1'] })
    const running = await seed({ labels: ['priority:1'], stage: 'build' })
    const unread = await seed({ labels: ['priority:1'] })
    await enqueue(low.id, 60)
    await enqueue(top.id, 10)
    await enqueue(held.id, 50, {
      input: { heldFrom: new Date().toISOString() },
      available: 'infinity',
    })
    await enqueue(locked.id, 45, { lockedFor: 5 })
    await enqueue(later.id, -30)
    await enqueue(running.id, 40)
    await enqueue(unread.id, 55)
    const reading = deps()
    reading.readIssue = async (repo, number, token) => {
      if (number === unread.issue) throw new Error('GitHub answered 502')
      return deps().readIssue(repo, number, token)
    }
    const before = new Map((await jobs()).map((j) => [j.id, j.available_at]))

    const result = await schedule(reading, AUTO)

    const after = new Map((await jobs()).map((j) => [j.id, j.available_at]))
    for (const kept of [held, locked, later, running, unread]) {
      expect(after.get(`job-${kept.id}`), `task ${kept.id}`).toBe(before.get(`job-${kept.id}`))
    }
    expect(after.get(`job-${top.id}`)).toBe(before.get(`job-${low.id}`))
    expect(after.get(`job-${low.id}`)).toBe(before.get(`job-${top.id}`))
    expect(
      (await decisions())
        .filter((d) => d.kind === 'order')
        .map((d) => d.taskId)
        .sort(),
    ).toEqual([low.id, top.id].sort())
    expect(result.failed).toBe(1)
  })

  it('copies no time from a job held after the queue was read, and orders it once the hold ends', async () => {
    const other = await seed({ labels: ['priority:5'] })
    const bug = await seed({ labels: ['priority:3', 'bug'] })
    await getDb().update(task).set({ repository: 'paulo/other' }).where(eq(task.id, other.id))
    await enqueue(other.id, 30)
    await enqueue(bug.id, 10)
    const before = new Map((await jobs()).map((j) => [j.id, j.available_at]))
    const judging = deps()
    const answer = judging.judge
    let holds = 0
    // A stopped line holds the other repository while the judge runs, after the queue was read.
    judging.judge = async (message) => {
      if (holds++ === 0) await holdRepository(getDb(), 'paulo/other')
      return answer(message)
    }

    const raced = await schedule(judging, AUTO)

    expect(raced.moved).toBe(0)
    const held = new Map((await jobs()).map((j) => [j.id, j.available_at]))
    expect(held.get(`job-${bug.id}`)).toBe(before.get(`job-${bug.id}`))
    expect(held.get(`job-${other.id}`)).toBe('infinity')

    await releaseHolds(getDb(), [])
    const next = await schedule(deps(), AUTO)

    expect(next.moved).toBe(2)
    const after = new Map((await jobs()).map((j) => [j.id, j.available_at]))
    expect(after.get(`job-${bug.id}`)).toBe(before.get(`job-${other.id}`))
    expect(after.get(`job-${other.id}`)).toBe(before.get(`job-${bug.id}`))
    expect(await dequeue()).toEqual([`job-${bug.id}`])
  })

  it('records nothing more and moves nothing on a second pass over the same queue', async () => {
    const first = await seed({ labels: ['priority:5'] })
    const bug = await seed({ labels: ['bug'] })
    await enqueue(first.id, 30)
    await enqueue(bug.id, 10)
    await schedule(deps(), AUTO)
    const recorded = (await decisions()).length

    const again = await schedule(deps(), AUTO)

    expect(again).toMatchObject({ moved: 0, recorded: 0, judged: 0 })
    expect(await decisions()).toHaveLength(recorded)
  })
})

describe('the scheduler in trial', () => {
  it('records its decisions and leaves the jobs, the tasks and the issues untouched', async () => {
    const first = await seed({ labels: ['priority:5'] })
    const bug = await seed({ labels: ['priority:3', 'bug'] })
    const vague = await seed({ labels: ['priority:4'], body: 'Make it better.' })
    judge.answers.set(vague.issue, NOT_READY)
    await enqueue(first.id, 30)
    await enqueue(bug.id, 20)
    await enqueue(vague.id, 10)
    const before = await jobs()

    await schedule(deps(), TRIAL)

    expect(await jobs()).toEqual(before)
    for (const t of [first, bug, vague]) expect(await stageOf(t.id)).toBe('intake')
    expect(api.callsTo('commentOnIssue')).toEqual([])
    expect(await getDb().select().from(question)).toEqual([])
    const rows = await decisions()
    const moved = rows.filter((d) => d.kind === 'order' && (d.detail as { moved: boolean }).moved)
    // The bug and the vague issue go ahead of the priority:5 task; each reordered task gets one row.
    expect(moved.map((d) => d.taskId).sort()).toEqual([first.id, bug.id, vague.id].sort())
    expect(
      moved.every(
        (d) => d.mode === 'trial' && (d.detail as { applied: boolean }).applied === false,
      ),
    ).toBe(true)
    expect(rows.filter((d) => d.kind === 'readiness')).toHaveLength(3)
    expect(rows.find((d) => d.kind === 'readiness' && d.taskId === vague.id)?.detail).toMatchObject(
      {
        verdict: 'needs_refinement',
        question: 'Which page shows the total?',
      },
    )
  })

  it('records no decision twice and asks the judge once per issue body over several passes', async () => {
    const first = await seed({ labels: ['priority:5'] })
    const bug = await seed({ labels: ['bug'] })
    await enqueue(first.id, 30)
    await enqueue(bug.id, 10)
    await schedule(deps(), TRIAL)
    const recorded = (await decisions()).length

    await schedule(deps(), TRIAL)

    expect(await decisions()).toHaveLength(recorded)
    expect(judge.asked).toHaveLength(2)
  })

  it('ends its pass when the drafter never answers and leaves the request behind a backlog for a worker (#1358)', async () => {
    for (let minutes = 9; minutes > 1; minutes--) await enqueue((await seed()).id, minutes)
    const request = await seed({
      body: 'Add a small welcome message to the README. Run the checks and request owner approval after checks pass and before merging.',
    })
    await enqueue(request.id, 1)
    judge.answers.set(
      request.issue,
      '{"verdict":"needs_refinement","missing":"no acceptance criterion","question":"What should be observable?","reason":"no_acceptance"}',
    )
    const before = await jobs()
    const d: SchedulerDeps = { ...deps(), judgeTimeoutMs: 20, drafter: () => new Promise(() => {}) }

    await schedule(d, TRIAL)

    expect(await jobs()).toEqual(before)
    const verdict = (await decisions()).find(
      (r) => r.kind === 'readiness' && r.taskId === request.id,
    )
    expect(verdict?.detail).toMatchObject({
      verdict: 'needs_refinement',
      draft: [],
      draftError: 'the drafter did not answer within 20 ms',
    })
    expect(await queueViews(getDb(), [request.id])).toEqual(
      new Map([
        [
          request.id,
          expect.objectContaining({
            position: 9,
            readiness: { verdict: 'needs_refinement', missing: 'no acceptance criterion' },
          }),
        ],
      ]),
    )
    // Not held: once the backlog is taken, a worker takes the request.
    for (const job of before.slice(0, 8)) expect(await dequeue()).toEqual([job.id])
    expect(await dequeue()).toEqual([`job-${request.id}`])
    expect(await stageOf(request.id)).toBe('intake')
  })
})

describe('the readiness of a newly queued issue', () => {
  it('asks for the owner’s wording behind a backlog and requeues the request once answered', async () => {
    for (let minutes = 9; minutes > 1; minutes--) await enqueue((await seed()).id, minutes)
    const backlog = await jobs()
    const request = await seed({
      body: 'Add a welcome sentence to the README. Ask the owner which exact wording to use.',
    })
    await enqueue(request.id, 1)
    const wording = 'What exact welcome sentence should the README use?'
    judge.answers.set(
      request.issue,
      JSON.stringify({
        verdict: 'needs_refinement',
        reason: 'owner_decision',
        missing: 'The owner will decide the wording.',
        question: wording,
      }),
    )

    expect((await queueViews(getDb(), [request.id])).get(request.id)?.position).toBe(9)
    await schedule(deps(), AUTO)
    await schedule(deps(), AUTO)

    expect(await jobs()).toEqual(backlog)
    expect(api.callsTo('commentOnIssue')).toEqual([
      [request.issue, expect.stringContaining(wording)],
    ])
    const questions = await getDb().select().from(question)
    expect(questions).toMatchObject([
      { taskId: request.id, origin: 'readiness', body: expect.stringContaining(wording) },
    ])
    expect(await inbox(getDb())).toMatchObject([
      {
        task: { id: request.id, stage: 'waiting' },
        kind: 'question',
        summary: expect.stringContaining(wording),
      },
    ])

    const answer = 'Welcome to the sandbox!'
    api
      .repo(REPO)
      .comment(request.issue, { body: answer, createdAt: new Date(Date.now() + 60_000) })
    const polled = await pollAnswers({
      db: getDb(),
      github: deps().github as never,
      api: api as never,
      inTransaction,
      ttlMs: 7 * 86_400_000,
    })

    expect(polled.answered).toEqual([questions[0].id])
    await schedule(deps(), AUTO)
    expect(await stageOf(request.id)).toBe('intake')
    expect((await queueViews(getDb(), [request.id])).get(request.id)?.position).toBe(9)
    expect(await getDb().select().from(question)).toMatchObject([{ answer }])
    expect(api.callsTo('commentOnIssue')).toHaveLength(1)
    expect(await inbox(getDb())).toEqual([])
  })

  it('in auto, sends a task whose issue needs refinement to wait for the owner with the question on the issue', async () => {
    const vague = await seed({ body: 'Make it better.' })
    const other = await seed()
    judge.answers.set(vague.issue, NOT_READY)
    await enqueue(vague.id, 30)
    await enqueue(other.id, 10)

    const result = await schedule(deps(), AUTO)

    expect(result).toMatchObject({ judged: 2, asked: 1 })
    expect(await stageOf(vague.id)).toBe('waiting')
    expect(await stageOf(other.id)).toBe('intake')
    expect((await jobs()).map((j) => j.id)).toEqual([`job-${other.id}`])
    const [comment] = api.callsTo('commentOnIssue')
    expect(comment[0]).toBe(vague.issue)
    expect(comment[1]).toContain('Which page shows the total?')
    expect(comment[1]).toContain('What the issue is missing: no acceptance criterion')
    const [asked] = await getDb().select().from(question)
    expect(asked).toMatchObject({ taskId: vague.id, origin: 'readiness', snapshotId: null })
    const [waiting] = await getDb().select().from(stageEvent).where(eq(stageEvent.stage, 'waiting'))
    expect(waiting.detail).toMatchObject({ readiness: true, question: asked.body })
    const verdict = (await decisions()).find((d) => d.kind === 'readiness' && d.taskId === vague.id)
    expect(verdict?.detail).toMatchObject({ verdict: 'needs_refinement', questionId: asked.id })
    // A held-back task is not ordered.
    expect((await decisions()).filter((d) => d.kind === 'order').map((d) => d.taskId)).toEqual([
      other.id,
    ])
  })

  describe('a blocked verdict in auto', () => {
    const blockedBy = (n: number) =>
      `{"verdict":"blocked","missing":"gateways#${n} is open","question":"","blockedBy":["${REPO}#${n}"]}`
    const withIssues = (state: 'open' | 'closed') => ({
      ...deps(),
      fetchIssue: async (_repo: string, number: number) => ({
        number,
        title: 't',
        body: '',
        labels: [],
        state,
      }),
    })

    it('fails the task blocked by the open issue and withdraws its run, asking nobody', async () => {
      const t = await seed()
      judge.answers.set(t.issue, blockedBy(9000))
      await enqueue(t.id, 10)

      await schedule(withIssues('open'), AUTO)

      expect(await stageOf(t.id)).toBe('failed')
      expect(await jobs()).toEqual([])
      expect(api.callsTo('commentOnIssue')).toEqual([])
      const [failed] = await getDb().select().from(stageEvent).where(eq(stageEvent.stage, 'failed'))
      expect(failed.detail).toMatchObject({ blockedBy: [`${REPO}#9000`], readiness: true })
    })

    it('lets the run go when the blocker it names is closed, or is the task itself', async () => {
      const own = await seed()
      judge.answers.set(own.issue, blockedBy(own.issue))
      await enqueue(own.id, 20)

      await schedule(withIssues('open'), { ...AUTO })
      expect(await stageOf(own.id)).toBe('intake')
      // Queued after the first pass: while 9001 was open it would hold this task back, as it should.
      const closed = await seed()
      judge.answers.set(closed.issue, blockedBy(9001))
      await enqueue(closed.id, 10)
      await schedule(withIssues('closed'), AUTO)
      expect(await stageOf(closed.id)).toBe('intake')
      expect((await jobs()).map((j) => j.id).sort()).toEqual(
        [`job-${closed.id}`, `job-${own.id}`].sort(),
      )
    })

    it('records the verdict only in trial', async () => {
      const t = await seed()
      judge.answers.set(t.issue, blockedBy(9002))
      await enqueue(t.id, 10)

      await schedule(withIssues('open'), TRIAL)

      expect(await stageOf(t.id)).toBe('intake')
      expect((await decisions())[0].detail).toMatchObject({ verdict: 'blocked' })
    })
  })

  it('asks in auto what a trial pass judged, without judging the issue again', async () => {
    const vague = await seed({ body: 'Make it better.' })
    judge.answers.set(vague.issue, NOT_READY)
    await enqueue(vague.id, 30)
    await schedule(deps(), TRIAL)

    await schedule(deps(), AUTO)

    expect(judge.asked).toHaveLength(1)
    expect(await stageOf(vague.id)).toBe('waiting')
  })

  it('lets a task run when the answer cannot be read, with the error recorded', async () => {
    const t = await seed()
    judge.answers.set(t.issue, 'It looks fine to me.')
    await enqueue(t.id, 30)

    await schedule(deps(), AUTO)

    expect(await stageOf(t.id)).toBe('intake')
    expect(await dequeue()).toEqual([`job-${t.id}`])
    const [verdict] = (await decisions()).filter((d) => d.kind === 'readiness')
    expect(verdict.detail).toMatchObject({
      verdict: 'ready',
      error: 'the answer holds no JSON object',
      costUsd: 0.01,
    })
  })

  it('records nothing when the judge fails, so the next pass judges the issue again', async () => {
    const t = await seed()
    await enqueue(t.id, 30)
    judge.fails = 'the model is down'

    const result = await schedule(deps(), AUTO)

    expect(result.failed).toBe(1)
    expect((await decisions()).filter((d) => d.kind === 'readiness')).toEqual([])
    expect(await stageOf(t.id)).toBe('intake')
  })

  it('judges an issue again once its body changed', async () => {
    const t = await seed()
    await enqueue(t.id, 30)
    await schedule(deps(), TRIAL)

    api.repo(REPO).issue(t.issue, { body: 'Done when: the total shows on the invoice page.' })
    await schedule(deps(), TRIAL)

    expect(judge.asked).toHaveLength(2)
    expect((await decisions()).filter((d) => d.kind === 'readiness')).toHaveLength(2)
  })

  it('judges only a first run: a run sent back with a note is not held back', async () => {
    const t = await seed()
    judge.answers.set(t.issue, NOT_READY)
    await enqueue(t.id, 30, { input: { feedback: 'the checks failed' } })

    await schedule(deps(), AUTO)

    expect(judge.asked).toEqual([])
    expect(await stageOf(t.id)).toBe('intake')
  })

  it('gives the run back its time when GitHub refuses the question, so the next pass asks again', async () => {
    const t = await seed()
    judge.answers.set(t.issue, NOT_READY)
    await enqueue(t.id, 30)
    const [before] = await jobs()
    api.fail('commentOnIssue', new Error('GitHub answered 502'), { times: 1 })

    const result = await schedule(deps(), { order: 'off', readiness: 'auto' })

    expect(result).toMatchObject({ asked: 0, failed: 1 })
    expect(await stageOf(t.id)).toBe('intake')
    expect(await jobs()).toEqual([before])
    expect(await getDb().select().from(question)).toEqual([])

    expect(await schedule(deps(), { order: 'off', readiness: 'auto' })).toMatchObject({
      judged: 0,
      asked: 1,
    })
    expect(await stageOf(t.id)).toBe('waiting')
  })

  it('asks the other owners and orders the queue when GitHub refuses one question', async () => {
    const refused = await seed({ body: 'Make it faster.' })
    const vague = await seed({ body: 'Make it better.' })
    const urgent = await seed({ labels: ['priority:1'] })
    judge.answers.set(refused.issue, NOT_READY)
    judge.answers.set(vague.issue, NOT_READY)
    await enqueue(refused.id, 40)
    await enqueue(vague.id, 30)
    await enqueue(urgent.id, 10)
    api.fail('commentOnIssue', new Error('GitHub answered 502'), {
      when: (issue) => issue === refused.issue,
    })

    const result = await schedule(deps(), AUTO)

    expect(result).toMatchObject({ judged: 3, asked: 1, failed: 1, moved: 2 })
    expect(await stageOf(refused.id)).toBe('intake')
    expect(await stageOf(vague.id)).toBe('waiting')
    expect((await getDb().select().from(question)).map((q) => q.taskId)).toEqual([vague.id])
    const verdict = (await decisions()).find(
      (d) => d.kind === 'readiness' && d.taskId === refused.id,
    )
    expect(verdict?.detail).not.toHaveProperty('questionId')
    expect((await jobs()).map((j) => j.input)).not.toContainEqual(
      expect.objectContaining({ askingFrom: expect.anything() }),
    )
    expect(await dequeue()).toEqual([`job-${urgent.id}`])
  })

  it('holds no lock while GitHub posts the question: the issue is closed meanwhile and its task stays cancelled', async () => {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NOT_READY)
    await enqueue(t.id, 30)
    let answer!: () => void
    const slow = new Promise<void>((resolve) => (answer = resolve))
    let posting!: () => void
    const posted = new Promise<void>((resolve) => (posting = resolve))
    api.before('commentOnIssue', async () => {
      posting()
      await slow
    })

    const pass = schedule(deps(), AUTO)
    await posted
    const closed = await within(
      closeIssue(t.issue).then(() => 'closed' as const),
      2_000,
    )
    answer()
    const result = await pass

    expect(closed).toBe('closed')
    expect(result).toMatchObject({ asked: 0, failed: 0 })
    expect(await stageOf(t.id)).toBe('cancelled')
    expect(await jobs()).toEqual([])
    expect(await getDb().select().from(question)).toEqual([])
  })

  it('revives no run when the issue is closed and GitHub then refuses the question', async () => {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NOT_READY)
    await enqueue(t.id, 30)
    api.before('commentOnIssue', async () => {
      await closeIssue(t.issue)
      throw new Error('GitHub answered 502')
    })

    expect(await schedule(deps(), AUTO)).toMatchObject({ asked: 0, failed: 1 })

    expect(await stageOf(t.id)).toBe('cancelled')
    expect(await jobs()).toEqual([])
  })

  it('queues the first run again once the owner answers, with the task back in intake', async () => {
    const vague = await seed({ body: 'Make it better.' })
    judge.answers.set(vague.issue, NOT_READY)
    await enqueue(vague.id, 30)
    await schedule(deps(), AUTO)
    api.repo(REPO).comment(vague.issue, {
      body: 'The invoice page.',
      createdAt: new Date(Date.now() + 60_000),
    })
    const runs: [number, number][] = []

    const polled = await pollAnswers({
      db: getDb(),
      github: deps().github as never,
      api: api as never,
      inTransaction: (work) =>
        getDb().transaction((tx) =>
          work(
            tx as never,
            async () => {
              throw new Error('a readiness question resumes no run')
            },
            async (taskId, questionId) => void runs.push([taskId, questionId]),
          ),
        ),
      ttlMs: 7 * 86_400_000,
    })

    const [asked] = await getDb().select().from(question)
    expect(polled.answered).toEqual([asked.id])
    expect(runs).toEqual([[vague.id, asked.id]])
    expect(await stageOf(vague.id)).toBe('intake')
    expect(asked).toMatchObject({ answer: 'The invoice page.' })
    expect(asked.resumedAt).not.toBeNull()
  })
})

describe('an issue that lacks only an acceptance criterion', () => {
  const NO_ACCEPTANCE =
    '{"verdict":"needs_refinement","missing":"no acceptance criterion","question":"What should be observable?","reason":"no_acceptance"}'
  const THREE = '{"criteria":["a test passes","the symbol exists","the output names it"]}'

  async function vague() {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NO_ACCEPTANCE)
    await enqueue(t.id, 30)
    return t
  }

  it('in auto, writes a drafted section once, keeps the run queued and does not judge the new body', async () => {
    const t = await vague()
    drafter.answer = THREE

    await schedule(deps(), AUTO)
    await schedule(deps(), AUTO)

    expect(drafter.writes).toHaveLength(1)
    expect(drafter.writes[0]).toContain('## Acceptance (drafted by the factory)\n\n- a test passes')
    expect(await stageOf(t.id)).toBe('intake')
    expect((await jobs()).map((j) => j.id)).toEqual([`job-${t.id}`])
    expect(api.callsTo('commentOnIssue')).toEqual([])
    expect(judge.asked).toHaveLength(1)
    const ready = (await decisions()).filter(
      (d) => d.kind === 'readiness' && (d.detail as { verdict: string }).verdict === 'ready',
    )
    expect(ready).toHaveLength(1)
  })

  it.each([
    ['no criteria', '{"criteria":[]}', ''],
    ['an answer that does not parse', 'no idea', ''],
    ['a drafter that throws', '', 'down'],
  ])('asks the owner as before for %s', async (_name, answer, fails) => {
    const t = await vague()
    Object.assign(drafter, { answer, fails })

    await schedule(deps(), AUTO)

    expect(drafter.writes).toEqual([])
    expect(await stageOf(t.id)).toBe('waiting')
    expect(await getDb().select().from(question)).toHaveLength(1)
  })

  it('in trial, stores the draft on the decision and edits nothing; auto then uses it', async () => {
    const t = await vague()
    drafter.answer = THREE

    await schedule(deps(), TRIAL)

    expect(drafter.writes).toEqual([])
    const verdict = (await decisions()).find((d) => d.kind === 'readiness' && d.taskId === t.id)
    expect(verdict?.detail).toMatchObject({
      draft: ['a test passes', 'the symbol exists', 'the output names it'],
    })

    await schedule(deps(), AUTO)

    expect(drafter.asked).toBe(1)
    expect(drafter.writes).toHaveLength(1)
    expect(await stageOf(t.id)).toBe('intake')
  })

  it("leaves the owner's edit alone when the issue changed after it was read", async () => {
    const t = await vague()
    drafter.answer = THREE
    const d = deps()
    d.drafter = async () => {
      api.repo(REPO).issue(t.issue, { body: 'The owner rewrote this.' })
      return { response: THREE, cost: 0 }
    }

    await schedule(d, AUTO)

    expect(drafter.writes).toEqual([])
    expect(api.repo(REPO).issue(t.issue).body).toBe('The owner rewrote this.')
    expect(await stageOf(t.id)).toBe('intake')
  })
})

describe('the readiness of a run a worker took before any pass saw it queued (#706)', () => {
  /** The run as the worker holds it: its job locked, its issue as GitHub holds it now. */
  async function held(t: { id: number; issue: number }) {
    await enqueue(t.id, 0, { lockedFor: 2 })
    const issue = await api.readIssue(REPO, t.issue)
    return {
      taskId: t.id,
      jobId: null,
      repository: REPO,
      issueNumber: t.issue,
      issue: { value: issue },
    }
  }
  const readiness = async () => (await decisions()).filter((d) => d.kind === 'readiness')

  it('asks for the greeting during a sandbox pause and defers only the ready run (#1356)', async () => {
    const request = await seed({ body: 'Ask the owner for the exact greeting before editing.' })
    const ready = await seed()
    const wording = 'What exact greeting should I use?'
    judge.answers.set(
      request.issue,
      JSON.stringify({ verdict: 'needs_refinement', missing: 'Greeting text', question: wording }),
    )
    await enqueue(request.id, 2)
    await enqueue(ready.id, 1)
    const d = deps()
    const worker = vi
      .spyOn(readinessWorker, 'startReadiness')
      .mockImplementation((id, input) =>
        readinessWorker.heldForReadiness(
          { ...d, holds: (run, mode) => readinessOfHeldRun(d, run, mode) },
          id,
          input,
          'auto',
        ),
      )
    try {
      await pauseOnRefusal(getDb(), '403: team is blocked: credit_exhausted')
      const queue = createQueueClient(jobBackend(), createOutbox())
      for (const lease of await jobBackend().dequeue({ batchSize: 2 })) {
        const input = runJob.inputSchema!.parse(lease.input)
        await runJob.handler({
          input,
          inputs: [input],
          queue,
          traceId: 'paused',
          attempt: lease.attempts,
          signal: new AbortController().signal,
          jobId: 'test-job',
          extendLease: async () => {},
        })
        await jobBackend().ack(lease.jobId, lease)
      }
      expect(await inbox(getDb())).toMatchObject([
        {
          task: { id: request.id, stage: 'waiting' },
          kind: 'question',
          summary: expect.stringContaining(wording),
        },
      ])
      expect(await jobs()).toMatchObject([{ input: { taskId: ready.id } }])
      expect(await dequeue()).toEqual([])
    } finally {
      worker.mockRestore()
      await endPause(getDb())
    }
  })

  it('in trial, records a verdict for the current title and body and lets the run start', async () => {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NOT_READY)

    expect(await readinessOfHeldRun(deps(), await held(t), 'trial')).toBe(false)

    const [verdict] = await readiness()
    expect(verdict).toMatchObject({ taskId: t.id, mode: 'trial' })
    expect(verdict.detail).toMatchObject({ verdict: 'needs_refinement' })
    expect(await stageOf(t.id)).toBe('intake')
    expect(api.callsTo('commentOnIssue')).toEqual([])
  })

  it('in auto, asks the owner before a sandbox starts and leaves the worker its own job', async () => {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NOT_READY)

    expect(await readinessOfHeldRun(deps(), await held(t), 'auto')).toBe(true)

    expect(await stageOf(t.id)).toBe('waiting')
    expect(api.callsTo('commentOnIssue')).toHaveLength(1)
    const [asked] = await getDb().select().from(question)
    expect((await readiness())[0].detail).toMatchObject({ questionId: asked.id })
    expect((await jobs()).map((j) => j.id)).toEqual([`job-${t.id}`])
  })

  it('in auto, fails a task blocked by an open issue at intake', async () => {
    const t = await seed()
    judge.answers.set(
      t.issue,
      `{"verdict":"blocked","missing":"#9000 is open","question":"","blockedBy":["${REPO}#9000"]}`,
    )
    const open = {
      ...deps(),
      fetchIssue: async (_repo: string, number: number) => ({
        number,
        title: 't',
        body: '',
        labels: [],
        state: 'open' as const,
      }),
    }

    expect(await readinessOfHeldRun(open, await held(t), 'auto')).toBe(true)

    expect(await stageOf(t.id)).toBe('failed')
  })

  it('lets the run start when GitHub refuses the question, leaving the worker its job', async () => {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NOT_READY)
    const run = await held(t)
    const [before] = await jobs()
    api.fail('commentOnIssue', new Error('GitHub answered 502'))

    expect(await readinessOfHeldRun(deps(), run, 'auto')).toBe(false)

    expect(await stageOf(t.id)).toBe('intake')
    expect(await jobs()).toEqual([before])
    expect(await getDb().select().from(question)).toEqual([])
  })

  it('holds nothing for a task cancelled while its question was posted', async () => {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NOT_READY)
    const run = await held(t)
    api.before('commentOnIssue', async () => {
      await closeIssue(t.issue)
    })

    expect(await readinessOfHeldRun(deps(), run, 'auto')).toBe(false)

    expect(await stageOf(t.id)).toBe('cancelled')
    expect(await getDb().select().from(question)).toEqual([])
  })

  it('holds nothing for a task that left intake while it was judged', async () => {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NOT_READY)
    const run = await held(t)
    await getDb().update(task).set({ stage: 'build' }).where(eq(task.id, t.id))

    expect(await readinessOfHeldRun(deps(), run, 'auto')).toBe(false)
    expect(api.callsTo('commentOnIssue')).toEqual([])
  })

  it.each([
    ['throws', { judgeTimeoutMs: 1_000 }, 'the judge failed: the model is down'],
    [
      'does not answer in time',
      { judgeTimeoutMs: 20 },
      'the judge failed: the judge did not answer within 20 ms',
    ],
  ])('lets the run start with the error recorded when the judge %s', async (name, over, error) => {
    const t = await seed()
    const d: SchedulerDeps = { ...deps(), ...over }
    if (name === 'throws') judge.fails = 'the model is down'
    else d.judge = () => new Promise(() => {})

    expect(await readinessOfHeldRun(d, await held(t), 'auto')).toBe(false)

    const [verdict] = await readiness()
    expect(verdict.detail).toMatchObject({ verdict: 'ready', error })
    expect(await stageOf(t.id)).toBe('intake')
  })

  it('lets the run start when the drafter of a needs-refinement verdict never answers (#1358)', async () => {
    const t = await seed({
      body: 'Add a small welcome message to the README. Request owner approval after checks pass and before merging.',
    })
    judge.answers.set(
      t.issue,
      '{"verdict":"needs_refinement","missing":"no acceptance criterion","question":"What should be observable?","reason":"no_acceptance"}',
    )
    const d: SchedulerDeps = { ...deps(), judgeTimeoutMs: 20, drafter: () => new Promise(() => {}) }

    expect(await readinessOfHeldRun(d, await held(t), 'trial')).toBe(false)

    const [verdict] = await readiness()
    expect(verdict.detail).toMatchObject({
      verdict: 'needs_refinement',
      draft: [],
      draftError: 'the drafter did not answer within 20 ms',
    })
    expect(await stageOf(t.id)).toBe('intake')
  })

  it('uses the verdict a pass recorded first, judging nothing again, and still holds in auto', async () => {
    const t = await seed({ body: 'Make it better.' })
    judge.answers.set(t.issue, NOT_READY)
    await enqueue(t.id, 30)
    await schedule(deps(), { order: 'off', readiness: 'trial' })
    // The worker takes the job the pass judged.
    await getPool().query(
      `update loopzero_jobs set locked_until = now() + interval '2 minutes', attempts = 1`,
    )
    const issue = await api.readIssue(REPO, t.issue)
    const run = {
      taskId: t.id,
      jobId: null,
      repository: REPO,
      issueNumber: t.issue,
      issue: { value: issue },
    }

    expect(await readinessOfHeldRun(deps(), run, 'auto')).toBe(true)

    expect(judge.asked).toHaveLength(1)
    expect(await readiness()).toHaveLength(1)
    expect(await stageOf(t.id)).toBe('waiting')
  })

  it('reuses one verdict when a pass and the worker judge the same issue at once', async () => {
    const t = await seed()
    await enqueue(t.id, 30)
    const issue = await api.readIssue(REPO, t.issue)
    const run = {
      taskId: t.id,
      jobId: null,
      repository: REPO,
      issueNumber: t.issue,
      issue: { value: issue },
    }

    await Promise.all([
      schedule(deps(), { order: 'off', readiness: 'trial' }),
      readinessOfHeldRun(deps(), run, 'trial'),
    ])

    expect(await readiness()).toHaveLength(1)
  })

  it('orders nothing for a run a worker holds once it is judged', async () => {
    const t = await seed()
    const run = await held(t)

    expect(await readinessOfHeldRun(deps(), run, 'auto')).toBe(false)
    await schedule(deps(), AUTO)

    expect(await readiness()).toHaveLength(1)
    expect((await decisions()).filter((d) => d.kind === 'order')).toEqual([])
  })
})

describe('what the panel shows of the queue', () => {
  it('gives each queued task its place, the reasons and the readiness verdict', async () => {
    const first = await seed({ labels: ['priority:5'] })
    const bug = await seed({ labels: ['priority:3', 'bug'] })
    const held = await seed()
    judge.answers.set(first.issue, '{"verdict":"ready","missing":"","question":""}')
    await enqueue(first.id, 30)
    await enqueue(bug.id, 10)
    await enqueue(held.id, 40, {
      input: { heldFrom: new Date().toISOString() },
      available: 'infinity',
    })
    await schedule(deps(), AUTO)

    const views = await queueViews(getDb(), [first.id, bug.id, held.id])

    expect(views.get(bug.id)).toEqual({
      position: 1,
      reasons: { priority: 3, bug: true, unblocks: 0 },
      readiness: { verdict: 'ready', missing: '' },
    })
    expect(views.get(first.id)).toMatchObject({ position: 2, reasons: { priority: 5 } })
    expect(views.get(held.id)).toEqual({ position: null, reasons: null, readiness: null })
  })
})

describe('one pass at a time', () => {
  it('runs no second pass while one holds the lock', async () => {
    let release = () => {}
    const holding = alone(
      getPool(),
      () => new Promise<string>((done) => (release = () => done('first'))),
    )
    await new Promise((done) => setTimeout(done, 50))

    const second = await alone(getPool(), async () => 'second')
    release()

    expect(second).toBeUndefined()
    expect(await holding).toBe('first')
    expect(await alone(getPool(), async () => 'third')).toBe('third')
  })
})
