import { recordDelivery } from '../ingest/record'
import { readFileSync } from 'node:fs'
import { appendToIssueBody } from '../factory/request-marker'
import { runPlan } from '../factory/plan'
import { FakeGithub } from '../../test/fake-github'
import { FakeSandbox } from '../factory/fake-sandbox'
import { requestPlan } from './request-plans'
import { createPlanIssues, savePlanItems, type WorkDeps } from './work'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl, type Database } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentRun,
  businessRequest,
  businessReview,
  ingress,
  plan,
  planItem,
  question,
  releaseCheckJourney,
  releaseCheckRound,
  repository,
  requestAnswer,
  schedulerDecision,
  stageEvent,
  task,
} from '../db/schema'
import { plain } from '../factory/public-text'
import { jobBackend } from '../factory/job-backend'
import { inTransaction, inTransactionForPlan } from '../factory/resume-queue'
import type { Issue } from '../github/issues'
import type { IssueComment } from '../github/pulls'

import {
  answerChatQuestion,
  readChatIssue,
  answerRequest,
  boardAnswerMarker,
  businessBoard,
  businessRound,
  CLAIM_WAIT_MS,
  createRequest,
  requestMarker,
  setPriority,
  settleRequest,
  type BusinessDeps,
} from './business-board'
import { reviewLive } from './business-review'

const OWNER = { id: 'owner', role: 'owner', actor: 'owner:token' }
const PM = { id: 'person:7', role: 'pm', person: 7, actor: 'person:7' }
const ALICE = { id: 'person:1', role: 'requester', person: 1, actor: 'person:1' }
const BOB = { id: 'person:2', role: 'requester', person: 2, actor: 'person:2' }
const VIEWER = { id: 'person:9', role: 'viewer', person: 9, actor: 'person:9' }
/** The GitHub user id of the factory's App in these tests; 7 is somebody else's bot. */
const APP = 42
const OTHER_BOT = 7

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  // The board reads each queued card's place from LoopZero's job table, which its own migration creates.
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query(
    'truncate table plan, loopzero_jobs, request_answer, request_priority, business_request, scheduler_decision, question, release_check_journey, release_check_round, stage_event, task, ingress, repository restart identity cascade',
  )
  await getDb().insert(repository).values({ fullName: 'Paulo/App', enabled: true })
  await getDb().insert(repository).values({ fullName: 'paulo/off', enabled: false })
})
afterAll(() => getStorageManager().dispose())

/** A database whose writes of `update` fail, as a dropped connection after GitHub answered would. */
function failingUpdates(db: Database): Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'update')
        return () => {
          throw new Error('the connection was lost')
        }
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value
    },
  })
}

let submissions = 0
const nextSubmission = () => `00000000-0000-4000-8000-${String(++submissions).padStart(12, '0')}`

/**
 * A GitHub that opens issues from 100 on as the App, keeps the comments and labels it was given, and can refuse a
 * write (a 4xx), or lose its answer after making it, or fail before making it (a dropped connection).
 */
function github(start: string[] = []) {
  const world = {
    issues: [] as (Issue & { repo: string; createdAt?: Date })[],
    /** Each comment with the issue it is on; one with no issue shows on every issue. */
    comments: [] as (IssueComment & { issue?: number })[],
    labels: [...start],
    create: 'ok' as 'ok' | 'refuse' | 'lose_answer' | 'drop',
    comment: 'ok' as 'ok' | 'lose_answer' | 'drop',
    /** Set, a comment waits for it before GitHub makes it. */
    commentGate: undefined as Promise<void> | undefined,
    /** Called when GitHub is asked for a comment, before it makes it. */
    onComment: undefined as (() => void) | undefined,
    /** How many of the next tokens GitHub refuses to give. */
    tokenFailures: 0,
    failLabelAfter: Infinity,
    /** Unset is the clock; set, it is a time past a claim's wait. */
    now: undefined as Date | undefined,
  }
  const deps: BusinessDeps = {
    db: getDb(),
    github: {
      installationToken: async () => {
        if (world.tokenFailures > 0) {
          world.tokenFailures -= 1
          throw new Error('GitHub answered 503 creating an installation token')
        }
        return { token: 't', expiresAt: new Date() } as never
      },
    },
    issues: {
      async createIssue(repo, _t, issue) {
        if (world.create === 'refuse') throw new Error('GitHub answered 422 creating an issue')
        if (world.create === 'drop') throw new Error('fetch failed')
        const number = 100 + world.issues.length
        world.issues.push({
          repo,
          number,
          title: issue.title,
          body: issue.body,
          labels: issue.labels ?? [],
          authorId: APP,
          createdAt: new Date(),
        })
        if (world.create === 'lose_answer') throw new Error('socket hang up')
        return { number, url: `https://github.com/${repo}/issues/${number}` }
      },
      async ensureLabel() {},
      async addLabels(_r, _t, _n, added) {
        world.labels.push(...added)
      },
      async removeLabel(_r, _t, _n, label) {
        if (world.failLabelAfter-- <= 0) throw new Error('GitHub answered 502 removing a label')
        world.labels = world.labels.filter((l) => l !== label)
      },
    },
    api: {
      async commentOnIssue(_r, _t, n, body) {
        if (world.comment === 'drop') throw new Error('fetch failed')
        world.onComment?.()
        await world.commentGate
        const id = String(500 + world.comments.length)
        world.comments.push({
          id,
          issue: n,
          body,
          author: 'factory[bot]',
          authorType: 'Bot',
          authorId: APP,
          association: 'NONE',
          createdAt: new Date(),
        })
        if (world.comment === 'lose_answer') throw new Error('socket hang up')
        return id
      },
      listIssueComments: async (_r, _t, n, since) =>
        world.comments.filter(
          (c) =>
            (c.issue === undefined || c.issue === n) &&
            (since === undefined || c.createdAt >= since),
        ),
    },
    readIssue: async (_repo, n) => ({
      state: 'open',
      ...world.issues.find((i) => i.number === n)!,
    }),
    readLabels: async () => [...world.labels],
    listIssuesSince: async (repo) =>
      world.issues
        .filter((i) => i.repo.toLowerCase() === repo.toLowerCase())
        .map((i) => ({ ...i, createdAt: i.createdAt ?? new Date() })),
    botUserId: APP,
    inTransaction,
    answerTtlMs: 7 * 86_400_000,
    now: () => world.now ?? new Date(),
  }
  return { world, deps }
}

/** The `issues` delivery of an issue, then the task it made, with its stages in order. */
type Event = { stage: string; detail?: Record<string, unknown>; at?: Date }
async function aTask(issueNumber: number, events: (string | Event)[]) {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `d-${issueNumber}-${Math.random()}`,
      event: 'issues',
      repository: 'paulo/app',
      payload: { issue: { number: issueNumber } },
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const list = events.map((e) => (typeof e === 'string' ? { stage: e } : e))
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: 'paulo/app',
      issueNumber,
      issueTitle: `Issue ${issueNumber}`,
      stage: list.at(-1)!.stage as never,
    })
    .returning({ id: task.id })
  for (const e of list)
    await db
      .insert(stageEvent)
      .values({ taskId: t.id, stage: e.stage as never, detail: e.detail ?? null, at: e.at })
  return t.id
}

const request = () => ({
  submissionId: nextSubmission(),
  repository: 'paulo/app',
  kind: 'bug' as const,
  title: 'The export button does nothing',
  description: 'Clicking Export on the report page does nothing.',
})

/** A request made on the board for issue `n` of `paulo/app`, for a task made with `aTask` (#1980). */
async function requestFor(n: number) {
  await getDb()
    .insert(businessRequest)
    .values({
      submissionId: nextSubmission(),
      repository: 'paulo/app',
      issueNumber: n,
      kind: 'bug',
      title: `Request ${n}`,
      digest: `request-${n}`,
    })
}

const cardsOf = async (subject: unknown, now?: number) =>
  (await businessBoard(getDb(), subject as never, now)).cards
const later = (world: { now: Date | undefined }) => {
  world.now = new Date(Date.now() + CLAIM_WAIT_MS + 1)
}

describe('creating a request', () => {
  it('records a PM as the creator, in both orders of the issue and its delivery', async () => {
    const { world, deps } = github()
    // The delivery comes first: the task exists before the request is recorded.
    await aTask(100, ['intake'])
    expect(await createRequest(deps, PM, request())).toMatchObject({
      repository: 'Paulo/App',
      number: 100,
    })
    expect(world.issues[0].labels).toEqual(['factory', 'bug'])
    // The request comes first: queued with no task until its delivery arrives.
    await createRequest(deps, PM, { ...request(), title: 'Second' })
    expect((await cardsOf(PM)).find((c) => c.issueNumber === 101)).toMatchObject({
      taskId: null,
      column: 'queued',
      mine: true,
    })
    await aTask(101, ['intake'])
    const mine = (await cardsOf(PM)).filter((c) => c.mine)
    expect(mine.map((c) => [c.issueNumber, c.taskId !== null]).sort()).toEqual([
      [100, true],
      [101, true],
    ])
    // Made a requester later, the same person still sees what they created.
    const asRequester = { ...PM, role: 'requester' }
    expect((await cardsOf(asRequester)).map((c) => c.issueNumber).sort()).toEqual([100, 101])
  })

  it('opens one issue for one submission, retried or sent twice at once', async () => {
    const { world, deps } = github()
    const one = request()
    const results = await Promise.allSettled([
      createRequest(deps, ALICE, one),
      createRequest(deps, ALICE, one),
    ])
    expect(world.issues).toHaveLength(1)
    expect(results.map((r) => r.status)).toContain('fulfilled')
    expect(await createRequest(deps, ALICE, one)).toMatchObject({ number: 100 })
    expect(world.issues).toHaveLength(1)
    await expect(createRequest(deps, BOB, one)).rejects.toThrow('not yours')
  })

  it('gives the submission back when GitHub refused it, so a retry opens it', async () => {
    const { world, deps } = github()
    const one = request()
    world.create = 'refuse'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('422')
    expect(await getDb().select().from(businessRequest)).toEqual([])
    world.create = 'ok'
    expect(await createRequest(deps, ALICE, one)).toMatchObject({ number: 100 })
  })

  it('keeps the submission when GitHub opened the issue and its answer was lost, and finds that issue', async () => {
    const { world, deps } = github()
    const one = request()
    world.create = 'lose_answer'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('socket hang up')
    world.create = 'ok'
    world.issues[0].body = appendToIssueBody(world.issues[0].body, 'Blocked by #10')
    // The retry finds the App's issue with the submission's marker: no second one.
    expect(await createRequest(deps, ALICE, one)).toMatchObject({ number: 100 })
    expect(world.issues).toHaveLength(1)
    expect((await cardsOf(ALICE))[0]).toMatchObject({ issueNumber: 100, mine: true })
  })

  it('keeps the submission when GitHub never answered, and opens it again only once no call can', async () => {
    const { world, deps } = github()
    const one = request()
    world.create = 'drop'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('fetch failed')
    world.create = 'ok'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('already being opened')
    expect((await cardsOf(ALICE))[0]).toMatchObject({ issueNumber: null, opening: 'opening' })
    later(world)
    expect((await cardsOf(ALICE, world.now!.getTime()))[0]).toMatchObject({
      opening: 'unconfirmed',
      claim: one.submissionId,
    })
    expect(await createRequest(deps, ALICE, one)).toMatchObject({ number: 100 })
    expect(world.issues).toHaveLength(1)
  })

  it.each(['settle', 'retry'])('keeps a claim that expires during the %s read', async (action) => {
    const { world, deps } = github()
    const one = request()
    const start = Date.now()
    world.now = new Date(start)
    world.create = 'lose_answer'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('socket hang up')
    world.create = 'ok'
    const issue = world.issues[0]
    issue.body = appendToIssueBody(issue.body, '## Acceptance')
    expect(issue.body.split('\n').at(-1)).toBe(requestMarker(one.submissionId))
    world.now = new Date(start + CLAIM_WAIT_MS - 1)
    const stale = {
      ...deps,
      listIssuesSince: async () => {
        world.now = new Date(start + CLAIM_WAIT_MS + 1)
        return []
      },
    }
    await expect(
      action === 'settle'
        ? settleRequest(stale, ALICE, one.submissionId)
        : createRequest(stale, ALICE, one),
    ).rejects.toThrow('being opened')
    expect(await settleRequest(deps, ALICE, one.submissionId)).toMatchObject({
      created: { number: 100 },
    })
    expect(world.issues).toHaveLength(1)
  })

  it('does not report a release when a retry filed the issue during settlement', async () => {
    const { deps, world } = github()
    const one = request()
    world.create = 'drop'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('fetch failed')
    later(world)
    world.create = 'ok'
    const stale = {
      ...deps,
      listIssuesSince: async () => {
        await createRequest(deps, ALICE, one)
        return []
      },
    }
    expect(await settleRequest(stale, ALICE, one.submissionId)).toMatchObject({
      created: { number: 100 },
    })
    expect(world.issues).toHaveLength(1)
  })

  it('finds the issue when the number was not recorded after GitHub opened it', async () => {
    const { world, deps } = github()
    const one = request()
    await expect(
      createRequest({ ...deps, db: failingUpdates(getDb()) }, ALICE, one),
    ).rejects.toThrow('connection was lost')
    expect(world.issues[0].body).toContain(requestMarker(one.submissionId))
    expect(await settleRequest(deps, ALICE, one.submissionId)).toMatchObject({
      created: { number: 100 },
    })
    expect(world.issues).toHaveLength(1)
  })

  it('never settles a submission from an issue the App did not open, even with its marker', async () => {
    const { world, deps } = github()
    const one = request()
    world.create = 'drop'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('fetch failed')
    // Somebody else's issue, labelled and carrying the same marker and title.
    world.issues.push({
      repo: 'Paulo/App',
      number: 300,
      title: one.title,
      body: requestMarker(one.submissionId),
      labels: ['factory'],
      authorId: OTHER_BOT,
    })
    await expect(settleRequest(deps, ALICE, one.submissionId)).rejects.toThrow('still being opened')
    later(world)
    expect(await settleRequest(deps, ALICE, one.submissionId)).toEqual({ released: true })
    expect(await getDb().select().from(businessRequest)).toEqual([])
    await expect(settleRequest(deps, BOB, one.submissionId)).rejects.toThrow('not yours')
  })

  it('refuses a retry of a submission that asks something else, so no issue is recorded against another repository', async () => {
    const { world, deps } = github()
    await getDb().insert(repository).values({ fullName: 'paulo/two', enabled: true })
    const one = request()
    world.create = 'drop'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('fetch failed')
    world.create = 'ok'
    later(world)
    for (const other of [
      { repository: 'paulo/two' },
      { title: 'Another title' },
      { kind: 'feature' as const },
      { description: 'Something else entirely.' },
    ])
      await expect(createRequest(deps, ALICE, { ...one, ...other })).rejects.toThrow(
        'send it as a new request',
      )
    expect(world.issues).toEqual([])
    expect(await createRequest(deps, ALICE, one)).toMatchObject({
      repository: 'Paulo/App',
      number: 100,
    })
  })

  it('finds the issue of a lost answer after it was closed, relabelled and renamed', async () => {
    const { world, deps } = github()
    const one = request()
    world.create = 'lose_answer'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('socket hang up')
    Object.assign(world.issues[0], { title: 'Renamed', labels: [], state: 'closed' })
    world.create = 'ok'
    later(world)
    expect(await createRequest(deps, ALICE, one)).toMatchObject({ number: 100 })
    expect(world.issues).toHaveLength(1)
  })

  it('keeps a claim it cannot reconcile: no App user id, or an issue of the App whose title and marker were edited away', async () => {
    const { world, deps } = github()
    const one = request()
    world.create = 'lose_answer'
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('socket hang up')
    world.create = 'ok'
    later(world)
    const blind = { ...deps, botUserId: undefined }
    await expect(createRequest(blind, ALICE, one)).rejects.toThrow('GITHUB_APP_BOT_USER_ID')
    await expect(settleRequest(blind, ALICE, one.submissionId)).rejects.toThrow(
      'GITHUB_APP_BOT_USER_ID',
    )
    // Its title and body were both edited after the lost answer: neither the marker nor the title is left.
    Object.assign(world.issues[0], { body: 'edited by hand', title: 'Renamed by hand' })
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('may be this request')
    await expect(settleRequest(deps, ALICE, one.submissionId)).rejects.toThrow(
      'may be this request',
    )
    expect(world.issues).toHaveLength(1)
    expect(await getDb().select().from(businessRequest)).toHaveLength(1)
  })

  it('refuses a repository that is not enabled', async () => {
    const { world, deps } = github()
    await expect(
      createRequest(deps, ALICE, { ...request(), repository: 'paulo/off' }),
    ).rejects.toThrow('not enabled')
    expect(world.issues).toEqual([])
  })
})

describe('how long a request is in its column', () => {
  it('counts from when the request was made on the board when its delivery came late', async () => {
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    const [r] = await getDb().select().from(businessRequest)
    const made = new Date(Date.now() - 3 * 86_400_000)
    await getDb()
      .update(businessRequest)
      .set({ createdAt: made })
      .where(eq(businessRequest.id, r.id))
    await aTask(100, ['intake'])
    expect((await cardsOf(ALICE))[0]).toMatchObject({ column: 'queued', since: made.toISOString() })
  })
})

describe('who sees what', () => {
  it('shows a requester only their own requests, and a PM and the owner every task', async () => {
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    await createRequest(deps, BOB, { ...request(), title: 'Bob' })
    await aTask(100, ['intake'])
    await aTask(101, ['intake'])
    await aTask(7, ['intake', 'build'])
    expect((await cardsOf(ALICE)).map((c) => c.issueNumber)).toEqual([100])
    expect((await cardsOf(BOB)).map((c) => c.issueNumber)).toEqual([101])
    expect(await cardsOf(PM)).toHaveLength(3)
    expect(await cardsOf(OWNER)).toHaveLength(3)
  })

  it('measures only the requests a viewer sees, and gives cost to a PM and the owner only', async () => {
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    await createRequest(deps, BOB, { ...request(), title: 'Bob' })
    const live = [
      'intake',
      'build',
      { stage: 'done', detail: { mergedSha: 'abc' } },
      { stage: 'released', detail: { tag: 'v1.0.0' } },
    ]
    const alice = await aTask(100, live)
    await aTask(101, ['intake', 'handoff', ...live.slice(1)])
    await aTask(7, ['intake', 'build'])
    await getDb()
      .insert(agentRun)
      .values([
        {
          taskId: alice,
          role: 'builder',
          harness: 'h',
          attempt: 1,
          durationMs: 1,
          ok: true,
          costUsd: 2,
        },
        {
          taskId: alice,
          role: 'reviewer',
          harness: 'h',
          attempt: 1,
          durationMs: 1,
          ok: true,
          costUsd: 1,
        },
      ])
    const metricsOf = async (subject: unknown) =>
      (await businessBoard(getDb(), subject as never, Date.now() + 1000, 90)).metrics

    const mine = await metricsOf(ALICE)
    expect(mine).toMatchObject({ periodDays: 90, live: 1, open: 0, liveWithoutPerson: 1 })
    expect(mine.requestToLive).not.toBeNull()
    expect('costPerRequest' in mine).toBe(false)

    const all = await metricsOf(PM)
    expect(all).toMatchObject({ live: 2, open: 1, liveWithoutPerson: 0.5, sentBack: 0 })
    // Bob's request reported no cost: the mean is Alice's, marked incomplete.
    expect(all.costPerRequest).toEqual({ meanUsd: 3, incomplete: true })
    expect((await metricsOf(OWNER)).costPerRequest).toEqual({ meanUsd: 3, incomplete: true })
  })

  it('counts a request as open before its delivery and once after it, never twice', async () => {
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    const metricsOf = async (subject: unknown) =>
      (await businessBoard(getDb(), subject as never, Date.now() + 1000)).metrics
    // Its issue is open, its delivery has not come: queued on the board, and open in the measures.
    expect((await cardsOf(ALICE)).map((c) => c.taskId)).toEqual([null])
    expect(await metricsOf(ALICE)).toMatchObject({ live: 0, open: 1, requestToLive: null })
    expect(await metricsOf(PM)).toMatchObject({ open: 1 })
    expect(await metricsOf(BOB)).toMatchObject({ open: 0 })
    // The delivery came: the same request, now with its task.
    await aTask(100, ['intake'])
    expect(await metricsOf(ALICE)).toMatchObject({ live: 0, open: 1 })
    expect(await metricsOf(PM)).toMatchObject({ open: 1 })
  })

  it('measures an ingested request from its first intake, never from its submission on the board', async () => {
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    await createRequest(deps, ALICE, { ...request(), title: 'Second' })
    // Both were submitted 40 days ago (a failed attempt kept the claim), and only now reached the factory.
    await getDb()
      .update(businessRequest)
      .set({ createdAt: new Date(Date.now() - 40 * 86_400_000) })
    await aTask(100, ['intake', 'build'])
    await aTask(101, ['intake', 'build', { stage: 'released', detail: { tag: 'v1.0.0' } }])
    const metrics = (await businessBoard(getDb(), ALICE as never, Date.now() + 1000)).metrics
    expect(metrics).toMatchObject({ live: 1, open: 1 })
    expect(metrics.requestToLive!.medianMs).toBeLessThan(60_000)
  })

  it('counts as sent back a request a person asked changes of, never one whose send-back was withdrawn', async () => {
    const released = { stage: 'released', detail: { tag: 'v1.0.0' } }
    const asked = { stage: 'intake', detail: { decision: 'request_changes', note: 'red' } }
    const withdrawn = { ...asked, detail: { ...asked.detail, withdrawn: true } }
    await aTask(100, ['intake', 'handoff', asked, 'build', released])
    await aTask(101, [
      'intake',
      'handoff',
      withdrawn,
      { stage: 'handoff', detail: { withdrawnDecisionId: 1 } },
      released,
    ])
    const metrics = (await businessBoard(getDb(), PM as never, Date.now() + 1000)).metrics
    expect(metrics).toMatchObject({ live: 2, sentBack: 0.5, liveWithoutPerson: 0 })
  })

  it('does not count the coordinator answering a question as a person stepping in', async () => {
    const live = ['intake', 'waiting', 'build', { stage: 'released', detail: { tag: 'v1.0.0' } }]
    const byBot = await aTask(100, live)
    const byPerson = await aTask(101, live)
    const answered = (taskId: number, answeredBy: string) => ({
      taskId,
      body: 'Which report?',
      commentId: '1',
      costUsd: 0,
      answer: 'The monthly one',
      answeredBy,
      answeredAt: new Date(),
    })
    await getDb()
      .insert(question)
      .values([answered(byBot, 'loopfactory[bot]'), answered(byPerson, 'loopfactory[bot], paulo')])
    // The release comes after both answers.
    await getDb()
      .update(stageEvent)
      .set({ at: new Date(Date.now() + 2000) })
      .where(eq(stageEvent.stage, 'released'))
    const metrics = (await businessBoard(getDb(), PM as never, Date.now() + 5000)).metrics
    expect(metrics).toMatchObject({ live: 2, liveWithoutPerson: 0.5 })
  })

  it('shows a viewer the cards of every requester, none of them theirs (#1238)', async () => {
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    await createRequest(deps, BOB, { ...request(), title: 'Bob' })
    await aTask(100, ['intake'])
    await aTask(101, ['intake'])
    const board = await businessBoard(getDb(), VIEWER)
    expect(board.role).toBe('viewer')
    expect(board.cards.map((c) => c.issueNumber).sort()).toEqual([100, 101])
    expect(board.cards.every((c) => !c.mine)).toBe(true)
  })
})

describe('the priority', () => {
  it('lets only a PM change it, replacing every label the scheduler reads as one, whatever its case', async () => {
    const { world, deps } = github(['priority:0', 'Priority: 7', 'bug', 'PRIORITY:2'])
    const id = await aTask(7, ['intake'])
    await expect(setPriority(deps, ALICE, id, 1)).rejects.toThrow('only a PM')
    await expect(setPriority(deps, PM, id, 9)).rejects.toThrow('a priority is one of')
    expect(await setPriority(deps, PM, id, 2)).toMatchObject({ priority: 2 })
    // The label that already says 2 stays; no second one is added.
    expect(world.labels).toEqual(['bug', 'PRIORITY:2'])
    expect((await cardsOf(PM))[0].priority).toBe(2)
  })

  it('records what the labels give after a change that failed halfway', async () => {
    const { world, deps } = github(['priority:1', 'priority:4'])
    const id = await aTask(7, ['intake'])
    world.failLabelAfter = 1
    await expect(setPriority(deps, PM, id, 3)).rejects.toThrow('502')
    // priority:1 is gone, priority:4 could not be taken off, priority:3 was added: the lowest, 3, is the priority.
    expect(world.labels).toEqual(['priority:4', 'priority:3'])
    expect((await cardsOf(PM))[0].priority).toBe(3)
  })

  it('shows what the scheduler read later, over what the board recorded before', async () => {
    const { deps } = github(['priority:2'])
    const id = await aTask(7, ['intake'])
    await setPriority(deps, PM, id, 2)
    await getDb()
      .insert(schedulerDecision)
      .values({
        taskId: id,
        kind: 'order',
        mode: 'auto',
        head: 'h',
        detail: { priority: 5, bug: false, unblocks: 0 },
        createdAt: new Date(Date.now() + 60_000),
      })
    expect((await cardsOf(PM))[0].priority).toBe(5)
  })
})

async function aQuestion(taskId: number, over: Partial<typeof question.$inferInsert> = {}) {
  const [q] = await getDb()
    .insert(question)
    .values({
      taskId,
      origin: 'readiness',
      body: 'Which report?',
      commentId: '1',
      costUsd: 0,
      askedAt: new Date(Date.now() - 60_000),
      ...over,
    })
    .returning()
  return q
}

const jobs = async () =>
  (await getPool().query<{ name: string }>('select name from loopzero_jobs order by id')).rows.map(
    (r) => r.name,
  )

describe('answering GitHub issues from owner chat', () => {
  const target = { repository: 'paulo/app', issueNumber: 88 }
  const reply = (questionId: number) => ({ ...target, questionId, answer: 'Hello!\n' })

  it('reads the GitHub state and comments with or without a released task', async () => {
    const { world, deps } = github()
    world.issues.push({
      repo: 'Paulo/App',
      number: 88,
      title: 'Greeting',
      body: 'Choose one',
      labels: [],
      state: 'closed',
    })
    await deps.api.commentOnIssue('Paulo/App', 't', 88, 'First')
    await deps.api.commentOnIssue('Paulo/App', 't', 89, 'Unrelated')
    await deps.api.commentOnIssue('Paulo/App', 't', 88, 'Last')
    expect(await readChatIssue(deps, target)).toMatchObject({
      repository: 'Paulo/App',
      issue: { state: 'closed', body: 'Choose one' },
      comments: [{ body: 'First' }, { body: 'Last' }],
      task: null,
      question: null,
    })
    const id = await aTask(88, ['released'])
    expect((await readChatIssue(deps, target)).task).toEqual({ id, stage: 'released' })
  })

  it('resolves the exact waiting issue and records one verified owner reply and resume', async () => {
    const { world, deps } = github()
    const other = await aTask(88, ['waiting'])
    await getDb().update(task).set({ repository: 'other/app' }).where(eq(task.id, other))
    const unrelated = await aQuestion(other)
    const id = await aTask(88, ['waiting'])
    const q = await aQuestion(id, { origin: 'agent', body: 'Greeting?' })
    expect(id).not.toBe(88)
    expect(await readChatIssue(deps, target)).toMatchObject({
      task: { id, stage: 'waiting' },
      question: { id: q.id, body: 'Greeting?' },
    })
    await expect(answerChatQuestion(deps, reply(unrelated.id))).rejects.toThrow('not waiting')
    expect(await answerChatQuestion(deps, reply(q.id))).toMatchObject({
      taskId: id,
      commentId: '500',
    })
    await expect(answerChatQuestion(deps, reply(q.id))).rejects.toThrow('already answered')
    const [stored] = await getDb().select().from(question).where(eq(question.id, q.id))
    expect(stored.answerReplies).toMatchObject([
      { verifiedOwner: true, text: 'Hello!\n', by: 'owner, in panel chat' },
    ])
    expect(world.comments).toMatchObject([{ issue: 88, body: expect.stringContaining('Hello!\n') }])
    expect(world.comments[0].body).toContain('panel chat')
    expect(await jobs()).toEqual(['resume-task'])
    expect((await readChatIssue(deps, target)).question).toBeNull()
  })

  it('refuses disabled repositories, missing tasks and superseded questions without side effects', async () => {
    const { world, deps } = github()
    await expect(answerChatQuestion(deps, reply(1))).rejects.toThrow('no GitHub task')
    const id = await aTask(88, ['waiting'])
    const q = await aQuestion(id)
    await aQuestion(id)
    const disabled = { ...reply(q.id), repository: 'paulo/off' }
    await expect(readChatIssue(deps, disabled)).rejects.toThrow('not enabled')
    await expect(answerChatQuestion(deps, disabled)).rejects.toThrow('not enabled')
    await expect(answerChatQuestion(deps, reply(q.id))).rejects.toThrow('not waiting')
    expect(world.comments).toEqual([])
    expect(await jobs()).toEqual([])
  })

  it('reconciles a lost comment confirmation without replacing the answer or queuing a second run', async () => {
    const { world, deps } = github()
    const id = await aTask(88, ['waiting'])
    const q = await aQuestion(id)
    world.comment = 'lose_answer'
    expect((await answerChatQuestion(deps, reply(q.id))).commentId).toBeNull()
    expect((await readChatIssue(deps, target)).unconfirmedAnswer).toEqual({
      questionId: q.id,
      answer: 'Hello!\n',
    })
    later(world)
    await expect(answerChatQuestion(deps, { ...reply(q.id), answer: 'Welcome!' })).rejects.toThrow(
      'original chat answer',
    )
    expect((await answerChatQuestion(deps, reply(q.id))).commentId).toBe('500')
    expect(world.comments).toHaveLength(1)
    expect(await jobs()).toEqual(['run-task'])
  })
})

describe('answering from the board', () => {
  it('shows the one-hour eligibility time only for builder questions in auto mode', async () => {
    const id = await aTask(7, ['intake', 'waiting'])
    await aQuestion(id)
    const current = async () => (await cardsOf(OWNER))[0].question
    try {
      vi.stubEnv('FACTORY_COORDINATOR_MODE', 'auto')
      expect(await current()).not.toHaveProperty('automaticAnswerAt')
      const q = await aQuestion(id, { origin: 'agent', commentId: '2' })
      expect(await current()).toMatchObject({
        id: q.id,
        automaticAnswerAt: new Date(q.askedAt.getTime() + 60 * 60_000).toISOString(),
      })
      for (const mode of ['trial', 'off']) {
        vi.stubEnv('FACTORY_COORDINATOR_MODE', mode)
        expect(await current()).not.toHaveProperty('automaticAnswerAt')
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([
    [OWNER, true],
    [PM, false],
  ] as const)(
    'records owner authority from the signed-in subject %j',
    async (subject, verifiedOwner) => {
      const { deps } = github()
      const id = await aTask(7, ['intake', 'waiting'])
      const q = await aQuestion(id)
      await answerRequest(deps, subject, id, q.id, 'Keep it open.')
      const [stored] = await getDb().select().from(question).where(eq(question.id, q.id))
      expect(stored.answerReplies).toMatchObject([
        { source: 'board', text: 'Keep it open.', verifiedOwner },
      ])
    },
  )

  it('records the deleted test files the owner waives, and refuses them from anyone else (#1642)', async () => {
    const { deps } = github()
    const id = await aTask(8, ['intake', 'waiting'])
    const q = await aQuestion(id)
    await expect(
      answerRequest(deps, PM, id, q.id, 'Delete it.', undefined, ['tests/preflight.sh']),
    ).rejects.toThrow('only the owner')
    await answerRequest(deps, OWNER, id, q.id, 'Delete it.', undefined, ['tests/preflight.sh'])
    const [stored] = await getDb().select().from(question).where(eq(question.id, q.id))
    expect(stored.answerReplies).toMatchObject([
      { source: 'board', verifiedOwner: true, waives: ['tests/preflight.sh'] },
    ])
  })

  it("makes the owner's answer that changes acceptance an owner correction, and no other answer (#1649)", async () => {
    const { deps } = github()
    const stored = async (id: number) =>
      (await getDb().select().from(question).where(eq(question.taskId, id)))[0].answerReplies
    const changed = await aTask(9, ['intake', 'build', 'waiting'])
    const asked = await aQuestion(changed, { origin: 'agent' })
    await expect(
      answerRequest(deps, PM, changed, asked.id, 'Delete it.', undefined, undefined, true),
    ).rejects.toThrow('only the owner')
    await answerRequest(deps, OWNER, changed, asked.id, 'Delete it.', undefined, undefined, true)
    expect(await stored(changed)).toMatchObject([
      { source: 'board', verifiedOwner: true, requestChanges: true },
    ])
    const waived = await aTask(10, ['intake', 'build', 'waiting'])
    const deleted = await aQuestion(waived, { origin: 'agent' })
    await answerRequest(deps, OWNER, waived, deleted.id, 'Delete both.', undefined, ['a.test.ts'])
    expect(await stored(waived)).toMatchObject([{ requestChanges: true, waives: ['a.test.ts'] }])
    const plain = await aTask(11, ['intake', 'build', 'waiting'])
    const ordinary = await aQuestion(plain, { origin: 'agent' })
    await answerRequest(deps, OWNER, plain, ordinary.id, 'Keep it open.')
    expect((await stored(plain))?.[0]).not.toHaveProperty('requestChanges')
  })

  it('stores a readiness answer the way poll-answers does: the task is queued for its first run', async () => {
    const { world, deps } = github()
    await createRequest(deps, ALICE, request())
    const id = await aTask(100, ['intake', 'waiting'])
    const q = await aQuestion(id)
    expect((await cardsOf(ALICE))[0]).toMatchObject({
      column: 'needs_answer',
      question: { id: q.id },
    })
    await expect(answerRequest(deps, BOB, id, q.id, 'the monthly one')).rejects.toThrow(
      'no such request',
    )
    await answerRequest(deps, ALICE, id, q.id, 'the monthly one')
    const [stored] = await getDb().select().from(question).where(eq(question.id, q.id))
    expect(stored.answer).toBe('the monthly one')
    expect(await jobs()).toEqual(['run-task'])
    expect(world.comments[0].body).toContain(boardAnswerMarker(q.id))
    expect(world.comments[0].body).toContain('the monthly one')
    const card = (await cardsOf(ALICE))[0]
    expect(card).toMatchObject({ column: 'queued', question: null, unpostedAnswer: null })
    await expect(answerRequest(deps, ALICE, id, q.id, 'again')).rejects.toThrow('already answered')
  })

  it("queues a builder's resume with the whole answer, and shows its place in the line", async () => {
    const { deps } = github()
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, { origin: 'agent', body: 'Which colour?' })
    const longest = 'x'.repeat(4_000)
    await answerRequest(deps, PM, id, q.id, longest)
    const [stored] = await getDb().select().from(question).where(eq(question.id, q.id))
    expect(stored.answer).toBe(longest)
    expect(await jobs()).toEqual(['resume-task'])
    expect((await cardsOf(PM))[0]).toMatchObject({ column: 'queued', queuePosition: 1 })
    const other = await aTask(8, ['intake', 'build', 'waiting'])
    const next = await aQuestion(other, { origin: 'agent' })
    await expect(answerRequest(deps, PM, other, next.id, 'y'.repeat(4_001))).rejects.toThrow(
      'longer than 4,000',
    )
  })

  it('takes one answer when two are sent at once', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'waiting'])
    const q = await aQuestion(id)
    const results = await Promise.allSettled([
      answerRequest(deps, PM, id, q.id, 'one'),
      answerRequest(deps, PM, id, q.id, 'two'),
    ])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(world.comments).toHaveLength(1)
    expect(await jobs()).toEqual(['run-task'])
  })

  it('keeps the answer when the comment was not confirmed, and tells the issue once on a retry', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, { origin: 'agent' })
    world.comment = 'drop'
    expect(await answerRequest(deps, PM, id, q.id, 'blue')).toMatchObject({ commentId: null })
    expect(await jobs()).toEqual(['resume-task'])
    expect((await cardsOf(PM))[0]).toMatchObject({
      column: 'queued',
      unpostedAnswer: { questionId: q.id },
    })
    // Another bot's comment with the marker is not the factory's.
    world.comments.push({
      id: '900',
      body: boardAnswerMarker(q.id),
      author: 'other[bot]',
      authorType: 'Bot',
      authorId: OTHER_BOT,
      association: 'NONE',
      createdAt: new Date(),
    })
    world.comment = 'lose_answer'
    // The first pass may still be posting: a retry waits for its turn.
    await expect(answerRequest(deps, PM, id, q.id, '')).rejects.toThrow('being posted')
    later(world)
    await expect(answerRequest(deps, PM, id, q.id, '')).rejects.toThrow('socket hang up')
    expect(world.comments).toHaveLength(2)
    // The comment the App made before its answer was lost is the one: no second.
    world.comment = 'ok'
    world.now = new Date(world.now!.getTime() + CLAIM_WAIT_MS + 1)
    expect(await answerRequest(deps, PM, id, q.id, '')).toMatchObject({ commentId: '501' })
    expect(world.comments).toHaveLength(2)
    expect((await getDb().select().from(requestAnswer))[0].commentId).toBe('501')
    expect((await cardsOf(PM))[0].unpostedAnswer).toBeNull()
  })

  it('posts one comment when a retry comes while the first pass is posting, or two retries come at once', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, { origin: 'agent' })
    let open!: () => void
    world.commentGate = new Promise((done) => (open = done))
    // The first pass holds its turn once GitHub was asked for its comment.
    const asked = new Promise<void>((done) => (world.onComment = done))
    const first = answerRequest(deps, PM, id, q.id, 'blue')
    try {
      await Promise.race([asked, first])
      await expect(answerRequest(deps, PM, id, q.id, '')).rejects.toThrow('being posted')
    } finally {
      open()
    }
    expect(await first).toMatchObject({ commentId: '500' })
    world.onComment = undefined
    expect(world.comments).toHaveLength(1)

    const other = await aTask(8, ['intake', 'build', 'waiting'])
    const next = await aQuestion(other, { origin: 'agent' })
    world.commentGate = undefined
    world.comment = 'drop'
    await answerRequest(deps, PM, other, next.id, 'red')
    world.comment = 'ok'
    later(world)
    const retries = await Promise.allSettled([
      answerRequest(deps, PM, other, next.id, ''),
      answerRequest(deps, PM, other, next.id, ''),
    ])
    expect(retries.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(world.comments).toHaveLength(2)
    expect(await jobs()).toEqual(['resume-task', 'resume-task'])
  })

  it('posts the comment on a retry after a token GitHub did not give, even with no App user id', async () => {
    const { world, deps } = github()
    const blind = { ...deps, botUserId: undefined }
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, { origin: 'agent' })
    world.tokenFailures = 1
    expect(await answerRequest(blind, PM, id, q.id, 'blue')).toMatchObject({ commentId: null })
    expect(world.comments).toEqual([])
    expect(await answerRequest(blind, PM, id, q.id, '')).toMatchObject({ commentId: '500' })
    expect(world.comments).toHaveLength(1)
  })

  it('looks again after a retry whose read of the comments failed, and posts once', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, { origin: 'agent' })
    world.comment = 'lose_answer'
    await answerRequest(deps, PM, id, q.id, 'blue')
    world.comment = 'ok'
    later(world)
    const failing = {
      ...deps,
      api: {
        ...deps.api,
        listIssueComments: async () => {
          throw new Error('GitHub answered 502 listing comments')
        },
      },
    }
    await expect(answerRequest(failing, PM, id, q.id, '')).rejects.toThrow('502')
    // The turn is given back as it was, so the comment the first pass made is still looked for.
    expect(await answerRequest(deps, PM, id, q.id, '')).toMatchObject({ commentId: '500' })
    expect(world.comments).toHaveLength(1)
  })

  it('posts nothing again after a lost answer whose comment lost its marker', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, { origin: 'agent' })
    world.comment = 'lose_answer'
    await answerRequest(deps, PM, id, q.id, 'blue')
    world.comment = 'ok'
    // Somebody edited the App's comment and took its marker out.
    world.comments[0].body = 'blue'
    later(world)
    await expect(answerRequest(deps, PM, id, q.id, '')).rejects.toThrow('may be this answer')
    expect(world.comments).toHaveLength(1)
    // The claim stays: a later retry still refuses rather than posting.
    world.now = new Date(world.now!.getTime() + CLAIM_WAIT_MS + 1)
    await expect(answerRequest(deps, PM, id, q.id, '')).rejects.toThrow('may be this answer')
    expect(world.comments).toHaveLength(1)
  })

  it('looks for the comment from the first pass, even after a later pass stopped holding its turn', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, { origin: 'agent' })
    world.comment = 'lose_answer'
    await answerRequest(deps, PM, id, q.id, 'blue')
    world.comment = 'ok'
    world.comments[0].body = 'blue'
    // A recovery took its turn long after, then its process stopped before it asked GitHub anything.
    const stopped = new Date(Date.now() + CLAIM_WAIT_MS + 1)
    await getDb().update(requestAnswer).set({ postingAt: stopped })
    world.now = new Date(stopped.getTime() + CLAIM_WAIT_MS + 1)
    await expect(answerRequest(deps, PM, id, q.id, '')).rejects.toThrow('may be this answer')
    expect(world.comments).toHaveLength(1)
  })

  it('posts nothing again after a lost answer when it cannot tell its own comments', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, { origin: 'agent' })
    world.comment = 'lose_answer'
    await answerRequest(deps, PM, id, q.id, 'blue')
    world.comment = 'ok'
    later(world)
    await expect(
      answerRequest({ ...deps, botUserId: undefined }, PM, id, q.id, ''),
    ).rejects.toThrow('GITHUB_APP_BOT_USER_ID')
    expect(world.comments).toHaveLength(1)
  })

  it('refuses a question that waited past its snapshot, as poll-answers would fail it', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'build', 'waiting'])
    const q = await aQuestion(id, {
      origin: 'agent',
      askedAt: new Date(Date.now() - 8 * 86_400_000),
    })
    await expect(answerRequest(deps, PM, id, q.id, 'x')).rejects.toThrow('not waiting')
    expect(world.comments).toEqual([])
    expect(await jobs()).toEqual([])
  })

  it('refuses an older question and an item that is not a GitHub issue, and stores nothing', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake', 'waiting'])
    const older = await aQuestion(id, { body: 'Old question' })
    await aQuestion(id)
    await expect(answerRequest(deps, PM, id, older.id, 'x')).rejects.toThrow('not waiting')
    await getDb().update(task).set({ source: 'linear' }).where(eq(task.id, id))
    await expect(answerRequest(deps, PM, id, older.id, 'x')).rejects.toThrow('only a GitHub issue')
    expect(world.comments).toEqual([])
    expect(await jobs()).toEqual([])
  })
})

describe('a request that shipped', () => {
  it('waits for its acceptance only on a release that names its versions, with its passed round of the same repository', async () => {
    const [round] = await getDb()
      .insert(releaseCheckRound)
      .values({ repository: 'paulo/app', tag: 'v1.2.0', sha: 'abc', mode: 'auto', state: 'passed' })
      .returning()
    await getDb()
      .insert(releaseCheckRound)
      .values({ repository: 'other/app', tag: 'v1.3.0', sha: 'abc', mode: 'auto', state: 'passed' })
    const merged = { stage: 'done', detail: { mergedSha: 'm' } }
    const released = (detail: Record<string, unknown>) => ({ stage: 'released', detail })
    await aTask(1, ['intake', merged, released({ tag: 'v1.2.0' })])
    await aTask(2, ['intake', merged, released({ releaseError: 'failed' })])
    await aTask(3, ['intake', merged, released({ tag: 'v1.3.0' })])
    // The catch-up of resolved work on the release branch names no version.
    await aTask(4, [
      'intake',
      { stage: 'done', detail: { unchanged: true } },
      released({ actor: 'factory', releaseBranch: 'main', resolvedSha: 'r' }),
    ])
    for (const n of [1, 2, 3, 4]) await requestFor(n)
    const cards = await cardsOf(PM)
    const of = (n: number) => cards.find((c) => c.issueNumber === n)
    expect(of(1)).toMatchObject({
      column: 'to_accept',
      inProduction: false,
      versions: ['v1.2.0'],
      releaseCheck: { roundId: round.id, tag: 'v1.2.0' },
    })
    expect(of(2)).toMatchObject({ column: 'ready', versions: [], releaseCheck: null })
    expect(of(3)).toMatchObject({ column: 'to_accept', versions: ['v1.3.0'], releaseCheck: null })
    expect(of(4)).toMatchObject({ column: 'ready', versions: [] })
  })

  it('names only the package a task changed in a multi-package release, and no round of another package', async () => {
    await getDb().insert(releaseCheckRound).values({
      repository: 'paulo/app',
      tag: 'b@2.0.0',
      sha: 'abc',
      mode: 'auto',
      state: 'passed',
    })
    const merged = { stage: 'done', detail: { mergedSha: 'm' } }
    await aTask(5, [
      'intake',
      merged,
      { stage: 'released', detail: { tag: 'a@1.0.0, b@2.0.0', versions: ['a@1.0.0'] } },
    ])
    await requestFor(5)
    expect((await cardsOf(PM))[0]).toMatchObject({
      column: 'to_accept',
      versions: ['a@1.0.0'],
      releaseCheck: null,
    })
  })

  it('holds only what was accepted and shipped in the last 14 days, newest first, and the older ones when asked (#1237)', async () => {
    const DAY = 86_400_000
    const now = Date.now()
    const merged = { stage: 'done', detail: { mergedSha: 'm' } }
    const shippedAgo = (days: number) => ({
      stage: 'released',
      detail: { tag: `v1.${days}.0` },
      at: new Date(now - days * DAY),
    })
    const accepted = [
      await aTask(10, ['intake', merged, shippedAgo(40)]),
      await aTask(11, ['intake', merged, shippedAgo(3)]),
      await aTask(12, ['intake', merged, shippedAgo(1)]),
      await aTask(13, ['intake', merged, shippedAgo(14)]),
    ]
    await aTask(14, ['intake', 'build'])
    for (const taskId of accepted)
      await getDb()
        .insert(businessReview)
        .values({ taskId, actor: 'pm', at: new Date(now) })
    const live = (view: { cards: { column: string; issueNumber: number | null }[] }) =>
      view.cards.filter((c) => c.column === 'accepted').map((c) => c.issueNumber)

    const recent = await businessBoard(getDb(), PM as never, now)
    expect(live(recent)).toEqual([12, 11, 13])
    expect(recent.olderLive).toBe(1)
    expect(recent.cards.some((c) => c.issueNumber === 14)).toBe(true)

    const all = await businessBoard(getDb(), PM as never, now, undefined, { olderLive: true })
    expect(live(all)).toEqual([12, 11, 13, 10])
    expect(all.olderLive).toBe(1)
  })

  it('never folds a request waiting for its acceptance, and marks it not reviewed past seven days (#1858)', async () => {
    const DAY = 86_400_000
    const now = Date.now()
    const merged = { stage: 'done', detail: { mergedSha: 'm' } }
    await aTask(20, [
      'intake',
      merged,
      { stage: 'released', detail: { tag: 'v1.0.0' }, at: new Date(now - 20 * DAY) },
    ])
    await aTask(21, [
      'intake',
      merged,
      { stage: 'released', detail: { tag: 'v1.1.0' }, at: new Date(now - 3 * DAY) },
    ])
    await requestFor(20)
    await requestFor(21)
    const view = await businessBoard(getDb(), PM as never, now)
    expect(view.olderLive).toBe(0)
    const of = (n: number) => view.cards.find((c) => c.issueNumber === n)
    expect(of(20)).toMatchObject({ column: 'to_accept', notReviewedDays: 20 })
    expect(of(21)).toMatchObject({ column: 'to_accept', notReviewedDays: null })
  })

  it('accepts what shipped with no request behind it, and keeps a request waiting for its requester (#1980)', async () => {
    const DAY = 86_400_000
    const now = Date.now()
    const merged = { stage: 'done', detail: { mergedSha: 'm' } }
    const shipped = { stage: 'released', detail: { tag: 'v1.0.0' }, at: new Date(now - DAY) }
    await aTask(30, ['intake', merged, shipped])
    await aTask(31, ['intake', merged, shipped])
    await requestFor(31)
    const cards = await cardsOf(OWNER, now)
    const of = (n: number) => cards.find((c) => c.issueNumber === n)
    expect(of(30)).toMatchObject({
      column: 'accepted',
      unrequested: true,
      versions: ['v1.0.0'],
      canAskForChanges: false,
    })
    expect(of(30)?.review).toBeUndefined()
    expect(of(31)).toMatchObject({ column: 'to_accept', versions: ['v1.0.0'] })
    expect(of(31)).not.toHaveProperty('unrequested')
  })

  it('shows a requester only their own older accepted requests', async () => {
    const DAY = 86_400_000
    const now = Date.now()
    const merged = { stage: 'done', detail: { mergedSha: 'm' } }
    const old = { stage: 'released', detail: { tag: 'v1.0.0' }, at: new Date(now - 40 * DAY) }
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    await createRequest(deps, BOB, { ...request(), title: 'Bob' })
    for (const taskId of [
      await aTask(100, ['intake', merged, old]),
      await aTask(101, ['intake', merged, old]),
    ])
      await getDb()
        .insert(businessReview)
        .values({ taskId, actor: 'pm', at: new Date(now) })
    const view = await businessBoard(getDb(), ALICE as never, now, undefined, { olderLive: true })
    expect(view.cards.map((c) => c.issueNumber)).toEqual([100])
    expect(view.olderLive).toBe(1)
    expect((await businessBoard(getDb(), ALICE as never, now)).cards).toEqual([])
  })

  it('gives a PM the journeys of a passed round, without its evidence', async () => {
    const [round] = await getDb()
      .insert(releaseCheckRound)
      .values({ repository: 'paulo/app', tag: 'v1.2.0', sha: 'abc', mode: 'auto', state: 'passed' })
      .returning()
    await getDb()
      .insert(releaseCheckJourney)
      .values({
        roundId: round.id,
        journey: 'sign-in',
        state: 'passed',
        oracle: 'sees the board',
        evidence: [{ shot: 1 }],
      })
    const view = await businessRound(getDb(), round.id)
    expect(view).toMatchObject({ tag: 'v1.2.0', journeys: [{ state: 'passed' }] })
    expect(JSON.stringify(view)).not.toContain('evidence')
    expect(JSON.stringify(view)).not.toContain('shot')
  })
})

describe('reviewing a live request', () => {
  const accept = { kind: 'accept' } as const
  const changes = { kind: 'changes', note: 'Fix @team <img> and #123' } as const
  async function live() {
    const { world, deps } = github()
    const original = await createRequest(deps, ALICE, request())
    if (!('number' in original)) throw new Error('Expected an ordinary issue')
    const id = await aTask(original.number, [{ stage: 'released', detail: { tag: 'v1.2.0' } }])
    return { world, deps, id }
  }
  it('checks the creator and shipment, and records the first acceptance only', async () => {
    const { deps, id, world } = await live()
    const notLive = [await aTask(23, ['intake']), await aTask(24, ['released'])]
    for (const decision of [accept, changes]) {
      for (const actor of [BOB, VIEWER, undefined])
        await expect(reviewLive(deps, actor, id, decision)).rejects.toThrow()
      for (const other of notLive)
        await expect(reviewLive(deps, PM, other, decision)).rejects.toThrow(/live/)
    }
    world.now = new Date()
    const result = await reviewLive(deps, ALICE, id, accept)
    expect(result).toEqual({ kind: 'accepted', actor: ALICE.actor, at: world.now.toISOString() })
    expect(await reviewLive(deps, PM, id, accept)).toEqual(result)
    expect((await cardsOf(ALICE))[0].review).toEqual(result)
    expect((await businessBoard(getDb(), ALICE)).metrics.reviews.accepted).toBe(1)
    await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/accepted/)
    expect(world.issues).toHaveLength(1)
  })
  it('hides and refuses changes for Linear even without a display identifier', async () => {
    const { deps, id } = await live()
    await getDb().update(task).set({ source: 'linear', issueNumber: -1 }).where(eq(task.id, id))
    expect((await cardsOf(PM)).find((c) => c.taskId === id)?.canAskForChanges).toBe(false)
    await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/GitHub/)
    expect(await reviewLive(deps, PM, id, accept)).toMatchObject({ kind: 'accepted' })
  })
  it('queues one plain follow-up for the requester when a PM asks, and reuses it until closed', async () => {
    const { deps, id, world } = await live()
    const result = await reviewLive(deps, PM, id, changes)
    expect(result).toMatchObject({ reused: false })
    expect(await reviewLive(deps, ALICE, id, changes)).toEqual({ ...result, reused: true })
    expect(world.issues).toHaveLength(2)
    expect(world.issues[1]).toMatchObject({
      repo: 'Paulo/App',
      title: 'Changes to #100 (v1.2.0)',
      labels: ['factory'],
    })
    expect(world.issues[1].body.split('\n\n')[0]).toBe(plain(changes.note))
    const view = await businessBoard(getDb(), ALICE)
    // The original waits for no decision now: it is shown inside its follow-up (#1858).
    expect(view.cards.find((c) => c.taskId === id)).toBeUndefined()
    expect(view.cards.find((c) => c.issueNumber === 101)).toMatchObject({
      column: 'queued',
      mine: true,
      followUpOf: { issueNumber: 100, versions: ['v1.2.0'], inProduction: false },
    })
    expect(view.metrics.reviews.changes).toBe(1)
    expect(await cardsOf(BOB)).toHaveLength(0)
    await aTask(101, ['intake'])
    expect((await cardsOf(ALICE)).filter((c) => c.issueNumber === 101)).toHaveLength(1)
    world.issues[1].state = 'closed'
    expect(await reviewLive(deps, PM, id, changes)).toMatchObject({ number: 102, reused: false })
  })
  it.each(['ok', 'drop'] as const)(
    'preserves the end of a full-length expanding note after %s',
    async (first) => {
      const { deps, id, world } = await live()
      const correction = ' @team <fix> include tax in the total'
      const note = '&'.repeat(2000 - correction.length) + correction
      world.create = first
      const write = reviewLive(deps, PM, id, { kind: 'changes', note })
      if (first === 'drop') {
        await expect(write).rejects.toThrow(/fetch/)
        later(world)
        world.create = 'ok'
        await reviewLive(deps, ALICE, id, changes)
      } else await write
      expect(world.issues[1].body.split('\n\n')[0]).toBe(
        '&amp;'.repeat(2000 - correction.length) + plain(correction),
      )
      expect((await getDb().select().from(businessReview))[0].note).toBe(note)
      expect(plain(note)).toHaveLength(2000)
    },
  )
  it('refuses an unbroken token that would truncate after escaping before claiming', async () => {
    const { deps, id, world } = await live()
    await expect(
      reviewLive(deps, PM, id, { kind: 'changes', note: '#1'.repeat(1000) }),
    ).rejects.toThrow(/shorten|split/i)
    expect(await getDb().select().from(businessReview)).toHaveLength(0)
    expect(world.issues).toHaveLength(1)
  })
  it('returns one issue to concurrent callers', async () => {
    const { deps, id, world } = await live()
    const results = await Promise.all(
      [PM, ALICE, PM].map((actor, i) =>
        reviewLive(deps, actor, id, { kind: 'changes', note: 'Correction ' + i }),
      ),
    )
    for (const [i, result] of results.entries())
      expect(result).toMatchObject({
        number: 101,
        reused: !world.issues[1].body.startsWith('Correction ' + i),
      })
    expect(results.filter((r) => r.kind === 'changes' && !r.reused)).toHaveLength(1)
    expect(world.issues).toHaveLength(2)
  })
  it.each([1, CLAIM_WAIT_MS + 1])(
    'protects a POST started just before expiry even %i ms after the original deadline',
    async (delay) => {
      const { deps, id, world } = await live()
      const start = Date.now()
      world.now = new Date(start)
      let posting!: () => void
      const started = new Promise<void>((resolve) => {
        posting = resolve
      })
      let resume!: () => void
      const gate = new Promise<void>((resolve) => {
        resume = resolve
      })
      const writer = {
        ...deps,
        issues: {
          ...deps.issues,
          ensureLabel: async () => {
            world.now = new Date(start + CLAIM_WAIT_MS - 1)
          },
          createIssue: async (...args: Parameters<BusinessDeps['issues']['createIssue']>) => {
            posting()
            await gate
            return deps.issues.createIssue(...args)
          },
        },
      }
      const writing = reviewLive(writer, PM, id, changes)
      await started
      world.now = new Date(start + CLAIM_WAIT_MS + delay)
      try {
        await expect(reviewLive(deps, ALICE, id, changes)).rejects.toThrow(/still opening/)
        expect(world.issues).toHaveLength(1)
        const [claim] = await getDb().select().from(businessReview)
        expect(claim.claimedAt?.getTime()).toBe(start + CLAIM_WAIT_MS - 1)
      } finally {
        resume()
        await writing
      }
      expect(await reviewLive(deps, ALICE, id, changes)).toMatchObject({ number: 101 })
      expect(world.issues).toHaveLength(2)
    },
  )
  it('allows time for a slow POST with a lost response to become visible', async () => {
    const { deps, id, world } = await live()
    const start = Date.now()
    world.now = new Date(start)
    world.create = 'lose_answer'
    const writer = {
      ...deps,
      issues: {
        ...deps.issues,
        createIssue: async (...args: Parameters<BusinessDeps['issues']['createIssue']>) => {
          world.now = new Date(start + CLAIM_WAIT_MS + 1)
          return deps.issues.createIssue(...args)
        },
      },
    }
    await expect(reviewLive(writer, PM, id, changes)).rejects.toThrow(/socket/)
    world.create = 'ok'
    await expect(
      reviewLive({ ...deps, listIssuesSince: async () => [] }, ALICE, id, changes),
    ).rejects.toThrow(/still opening/)
    expect(await reviewLive(deps, ALICE, id, changes)).toMatchObject({ number: 101, reused: true })
    expect(world.issues).toHaveLength(2)
  })
  it.each(['open', 'error'])(
    'rechecks a stale %s read after a closed follow-up is replaced',
    async (state) => {
      const { deps, id, world } = await live()
      await reviewLive(deps, PM, id, changes)
      const waiter = {
        ...deps,
        readIssue: async (...args: Parameters<BusinessDeps['readIssue']>) => {
          const old = await deps.readIssue(...args)
          world.issues[1].state = 'closed'
          await reviewLive(deps, PM, id, changes)
          if (state === 'error') throw new Error('obsolete read')
          return old
        },
      }
      expect(await reviewLive(waiter, ALICE, id, changes)).toMatchObject({
        number: 102,
        reused: true,
      })
      expect(world.issues).toHaveLength(3)
    },
  )
  async function pausedPreparation() {
    const { deps, id, world } = await live()
    const at = new Date()
    world.now = at
    let preparing!: () => void
    const started = new Promise<void>((resolve) => {
      preparing = resolve
    })
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    const writer = {
      ...deps,
      issues: {
        ...deps.issues,
        ensureLabel: async () => {
          preparing()
          await gate
        },
      },
    }
    const first = reviewLive(writer, PM, id, changes)
    await started
    return { deps, id, world, at, resume, first }
  }
  it('reclaims expired label preparation with the original note, actor and time and fences the old writer', async () => {
    const { deps, id, world, at, resume, first } = await pausedPreparation()
    later(world)
    try {
      expect(
        await reviewLive(deps, ALICE, id, { kind: 'changes', note: 'Replacement' }),
      ).toMatchObject({ number: 101, reused: true })
      expect(world.issues[1].body.split('\n\n')[0]).toBe(plain(changes.note))
      expect(await getDb().select().from(businessReview)).toMatchObject([
        { actor: PM.actor, at, note: changes.note },
      ])
    } finally {
      resume()
      await first
    }
    expect(world.issues).toHaveLength(2)
  })
  it('does not start a new submission when a displaced preparer resumes after the winning issue closed', async () => {
    const { deps, id, world, resume, first } = await pausedPreparation()
    later(world)
    try {
      await reviewLive(deps, ALICE, id, changes)
      world.issues[1].state = 'closed'
    } finally {
      resume()
    }
    expect(await first).toMatchObject({ number: 101 })
    expect(world.issues).toHaveLength(2)
  })
  it('rechecks a lost issue that becomes visible during retry label preparation', async () => {
    const { deps, id, world } = await live()
    world.create = 'lose_answer'
    await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/socket/)
    later(world)
    world.create = 'ok'
    let visible = false
    const retry = {
      ...deps,
      listIssuesSince: async (...args: Parameters<BusinessDeps['listIssuesSince']>) =>
        visible ? deps.listIssuesSince(...args) : [],
      issues: {
        ...deps.issues,
        ensureLabel: async () => {
          visible = true
        },
      },
    }
    expect(await reviewLive(retry, ALICE, id, changes)).toMatchObject({ number: 101, reused: true })
    expect(world.issues).toHaveLength(2)
  })
  it('reconciles a prior lost write when its retry stopped during preparation', async () => {
    const { deps, id, world } = await live()
    world.create = 'lose_answer'
    await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/socket/)
    later(world)
    world.create = 'ok'
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    let started!: () => void
    const preparing = new Promise<void>((resolve) => {
      started = resolve
    })
    const retry = reviewLive(
      {
        ...deps,
        listIssuesSince: async () => [],
        issues: {
          ...deps.issues,
          ensureLabel: async () => {
            started()
            await gate
          },
        },
      },
      ALICE,
      id,
      changes,
    )
    await preparing
    world.now = new Date(world.now!.getTime() + CLAIM_WAIT_MS + 1)
    try {
      expect(await reviewLive(deps, ALICE, id, changes)).toMatchObject({ number: 101 })
    } finally {
      resume()
      await retry
    }
    expect(world.issues).toHaveLength(2)
  })
  it.each(['label', 'refuse'])(
    'keeps a lost submission when its retry fails at %s',
    async (failure) => {
      const { deps, id, world } = await live()
      world.create = 'lose_answer'
      await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/socket/)
      later(world)
      world.create = 'refuse'
      const retry = {
        ...deps,
        listIssuesSince: async () => [],
        issues: {
          ...deps.issues,
          ensureLabel: async () => {
            if (failure === 'label') throw new Error('label failed')
          },
        },
      }
      await expect(reviewLive(retry, ALICE, id, changes)).rejects.toThrow(/label failed|422/)
      world.create = 'ok'
      expect(await reviewLive(deps, ALICE, id, changes)).toMatchObject({ number: 101 })
      expect(world.issues).toHaveLength(2)
    },
  )
  it('allows acceptance after expired label preparation and prevents the old worker posting', async () => {
    const { deps, id, world, resume, first } = await pausedPreparation()
    await expect(reviewLive(deps, ALICE, id, accept)).rejects.toThrow(/Changes/)
    later(world)
    try {
      expect(await reviewLive(deps, ALICE, id, accept)).toMatchObject({
        kind: 'accepted',
        actor: ALICE.actor,
      })
    } finally {
      resume()
      await expect(first).rejects.toThrow(/accepted/)
    }
    expect(world.issues).toHaveLength(1)
  })
  it('keeps the original actor, timestamp and text through an expired claim', async () => {
    const { deps, id, world } = await live()
    world.now = new Date()
    const at = world.now
    world.create = 'drop'
    await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/fetch/)
    expect((await businessBoard(getDb(), PM, Date.now() + 8 * 86400000)).metrics.reviews).toEqual({
      accepted: 0,
      changes: 0,
      unreviewed: 1,
    })
    later(world)
    world.create = 'ok'
    expect(await reviewLive(deps, ALICE, id, { kind: 'changes', note: 'Different' })).toMatchObject(
      { reused: true },
    )
    expect(world.issues[1].body).toContain(plain(changes.note))
    expect(await getDb().select().from(businessReview)).toMatchObject([
      { at, actor: PM.actor, note: changes.note },
    ])
  })
  it('reconciles a lost answer even when another writer reclaims between the final read and lock', async () => {
    const { deps, id, world } = await live()
    world.create = 'drop'
    await expect(reviewLive(deps, ALICE, id, changes)).rejects.toThrow(/fetch/)
    let reads = 0
    const waiter = {
      ...deps,
      listIssuesSince: async (...args: Parameters<BusinessDeps['listIssuesSince']>) => {
        const snapshot = await deps.listIssuesSince(...args)
        if (++reads === 1) {
          later(world)
          world.create = 'lose_answer'
          await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/socket/)
        }
        return snapshot
      },
    }
    expect(await reviewLive(waiter, ALICE, id, { ...changes, note: 'Another note' })).toMatchObject(
      { number: 101, reused: true },
    )
    expect(reads).toBe(2)
    expect(world.issues).toHaveLength(2)
    expect(await getDb().select().from(businessRequest)).toHaveLength(2)
  })
  it('reads again when the active writer loses its response during the final GitHub read', async () => {
    const { deps, id, world } = await live()
    let start!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    const writer = {
      ...deps,
      issues: {
        ...deps.issues,
        createIssue: async (...args: Parameters<BusinessDeps['issues']['createIssue']>) => {
          start()
          await gate
          return deps.issues.createIssue(...args)
        },
      },
    }
    world.create = 'lose_answer'
    const writing = expect(reviewLive(writer, PM, id, changes)).rejects.toThrow(/socket/)
    await started
    let scans = 0
    const waiter = {
      ...deps,
      listIssuesSince: async (...args: Parameters<BusinessDeps['listIssuesSince']>) => {
        const snapshot = await deps.listIssuesSince(...args)
        if (++scans === 1) {
          resume()
          await writing
        }
        return snapshot
      },
    }
    expect(await reviewLive(waiter, ALICE, id, { ...changes, note: 'Another note' })).toMatchObject(
      { number: 101, reused: true },
    )
    expect(scans).toBe(2)
    expect(world.issues).toHaveLength(2)
  })
  it('uses a committed winner even if a concurrent reconciliation read fails', async () => {
    const { deps, id, world } = await live()
    world.create = 'lose_answer'
    await expect(reviewLive(deps, ALICE, id, changes)).rejects.toThrow(/socket/)
    const waiter = {
      ...deps,
      listIssuesSince: async () => {
        await reviewLive(deps, PM, id, changes)
        throw new Error('stale read')
      },
    }
    expect(await reviewLive(waiter, ALICE, id, { ...changes, note: 'Another note' })).toMatchObject(
      { number: 101, reused: true },
    )
    expect(world.issues).toHaveLength(2)
  })
  it('ignores quoted markers and other authors when recovering a lost response', async () => {
    const { deps, id, world } = await live()
    world.create = 'lose_answer'
    await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/socket/)
    const issue = world.issues[1]
    world.issues.unshift(
      { ...issue, number: 401, authorId: OTHER_BOT },
      { ...issue, number: 402, body: issue.body + '\nother footer' },
    )
    expect(await reviewLive(deps, ALICE, id, { ...changes, note: 'Another note' })).toMatchObject({
      number: 101,
      reused: true,
    })
    expect(world.issues).toHaveLength(4)
  })
  it.each(['multiple', 'already assigned'])(
    'refuses %s marker matches without another write',
    async (conflict) => {
      const { deps, id, world } = await live()
      world.create = 'lose_answer'
      await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/socket/)
      if (conflict === 'multiple') world.issues.push({ ...world.issues[1], number: 102 })
      else await getDb().update(businessRequest).set({ issueNumber: 101 })
      later(world)
      await expect(reviewLive(deps, PM, id, changes)).rejects.toThrow(/Cannot tell/)
      expect((await getDb().select().from(businessReview))[0].requestId).toBeNull()
      expect(await getDb().select().from(businessRequest)).toHaveLength(1)
    },
  )
})

describe('plans inside Requests', () => {
  it('has a review-to-plan foreign key after upgrading a database that recorded 0091', async () => {
    const { rows } = await getPool().query(
      `select conname from pg_constraint where conrelid='business_review'::regclass and confrelid='plan'::regclass and contype='f'`,
    )
    expect(rows).toEqual([{ conname: 'business_review_plan_id_plan_id_fk' }])
  })
  it('backfills historical plans without losing their dates, selections or issued steps', async () => {
    const db = getDb()
    const createdAt = new Date(Date.now() - 3 * 86_400_000)
    const rows = await db
      .insert(plan)
      .values(
        (['planning', 'ready', 'failed', 'ready', 'created'] as const).map((status, i) => ({
          repository: 'Paulo/App',
          status,
          createdAt,
          goal: 'Goal ' + i + '\nPrivate details',
        })),
      )
      .returning()
    await db.insert(planItem).values([
      { planId: rows[1].id, title: 'Draft', body: 'A', position: 0 },
      { planId: rows[3].id, title: 'Filed', body: 'B', position: 0, issueNumber: 71 },
      { planId: rows[3].id, title: 'Next', body: 'C', position: 1 },
      { planId: rows[4].id, title: 'Done', body: 'D', position: 0, issueNumber: 72 },
      { planId: rows[4].id, title: 'Skipped', body: 'E', position: 1, selected: false },
    ])
    const migration = readFileSync('drizzle/0091_request_plans.sql', 'utf8')
    for (const statement of migration.split('--> statement-breakpoint').slice(-2))
      await getPool().query(statement)
    await aTask(72, [{ stage: 'released', detail: { tag: 'v1' } }])
    const cards = await cardsOf(OWNER)
    expect(cards).toHaveLength(5)
    const byTitle = (n: number) => cards.find((c) => c.title === 'Goal ' + n)
    expect(byTitle(0)?.column).toBe('queued')
    expect(byTitle(1)?.column).toBe('needs_answer')
    expect(byTitle(2)?.column).toBe('with_engineering')
    expect(byTitle(3)?.plan).toMatchObject({ confirmed: true, filed: 1, total: 2 })
    expect(byTitle(4)).toMatchObject({ column: 'to_accept', plan: { total: 1, live: 1 } })
    expect((await requestPlan(db, OWNER, rows[4].id)).goal).toContain('Private details')
    expect((await cardsOf(VIEWER)).map((c) => c.title)).not.toContain('Goal 1')
    expect(
      (await db.select().from(businessRequest)).every(
        (r) => r.createdAt.getTime() === createdAt.getTime(),
      ),
    ).toBe(true)
    expect(await cardsOf(ALICE)).toEqual([])
  })
  it('migrates a created plan with pending steps and preserves a previous individual acceptance separately', async () => {
    const db = getDb()
    const [legacy] = await db
      .insert(plan)
      .values({ repository: 'Paulo/App', goal: 'Legacy', status: 'created' })
      .returning()
    await db.insert(planItem).values([
      { planId: legacy.id, position: 0, title: 'First', body: 'one', issueNumber: 70 },
      { planId: legacy.id, position: 1, title: 'Remaining', body: 'two' },
    ])
    const first = await aTask(70, [{ stage: 'released', detail: { tag: 'v1' } }])
    await db.insert(businessReview).values({ taskId: first, actor: 'previous', at: new Date() })
    for (const sql of readFileSync('drizzle/0091_request_plans.sql', 'utf8')
      .split('--> statement-breakpoint')
      .slice(-2))
      await getPool().query(sql)
    expect((await cardsOf(OWNER))[0]).toMatchObject({
      column: 'needs_answer',
      plan: { confirmed: true, filed: 1, total: 2 },
    })
    const { deps } = github()
    const work = {
      ...deps,
      issues: { ...deps.issues, createMilestone: async () => 42 },
    } as unknown as WorkDeps
    expect((await createPlanIssues(work, legacy.id, { start: true })).created).toEqual([100])
    await aTask(100, [{ stage: 'released', detail: { tag: 'v2' } }])
    const [card] = await cardsOf(OWNER)
    expect(card.column).toBe('to_accept')
    expect(card.review).toBeUndefined()
    expect((await businessBoard(db, OWNER)).metrics.reviews.accepted).toBe(0)
    expect(await reviewLive(deps, OWNER, first, { kind: 'accept' })).toMatchObject({
      actor: OWNER.actor,
    })
    expect(await db.select().from(businessReview)).toHaveLength(2)
    expect((await businessBoard(db, OWNER)).metrics.reviews.accepted).toBe(1)
  })
  async function drafted() {
    const { deps, world } = github()
    deps.planTransaction = inTransactionForPlan
    const input = { ...request(), large: true }
    const result = await createRequest(deps, ALICE, input)
    if (!('planId' in result)) throw new Error('Missing plan')
    expect(await createRequest(deps, ALICE, input)).toEqual(result)
    expect(
      (await getPool().query("select * from loopzero_jobs where name='plan-run'")).rows,
    ).toHaveLength(1)
    const api = new FakeGithub()
    api.repo('Paulo/App').prepare()
    await runPlan(
      {
        db: getDb(),
        api,
        sandbox: new FakeSandbox(),
        github: {
          installationToken: async () => ({
            token: 't',
            expiresAt: new Date(Date.now() + 3600000),
          }),
        },
        harness: () => ({
          name: 'planner',
          egress: async () => [],
          run: async () => ({
            ok: true,
            costUsd: 0.5,
            summary: JSON.stringify({
              summary: 'Three steps',
              issues: ['Export', 'Import', 'Optional'].map((title) => ({
                title,
                body: title + ' data',
              })),
            }),
          }),
        }),
      },
      result.planId,
    )
    const draft = await requestPlan(getDb(), ALICE, result.planId)
    expect(draft.status, draft.error ?? '').toBe('ready')
    const work = {
      db: getDb(),
      github: deps.github,
      issues: { ...deps.issues, createMilestone: async () => 42 },
      recovery: deps,
    } as unknown as WorkDeps
    return { deps, world, work, draft }
  }
  it('drafts a large request before filing any issue', async () => {
    const { world, draft } = await drafted()
    expect(world.issues).toEqual([])
    expect(draft).not.toHaveProperty('costUsd')
    expect(await cardsOf(ALICE)).toMatchObject([
      { column: 'needs_answer', plan: { total: 3, confirmed: false, filed: 0 } },
    ])
    expect(await cardsOf(BOB)).toEqual([])
    for (const subject of [BOB, VIEWER, PM])
      await expect(requestPlan(getDb(), subject, draft.id)).rejects.toThrow('no such request')
    expect((await cardsOf(VIEWER))[0].plan?.steps).toEqual([])
    expect((await requestPlan(getDb(), OWNER, draft.id)).items).toHaveLength(3)
  })
  it.each(['several_changes', 'no_acceptance', 'ready', 'unreadable'])(
    'judges an unmarked request with %s',
    async (reason) => {
      const { deps, world } = github()
      deps.planTransaction = inTransactionForPlan
      deps.judge = async () => ({
        cost: 0,
        response:
          reason === 'unreadable'
            ? '?'
            : JSON.stringify({
                verdict: reason === 'ready' ? 'ready' : 'needs_refinement',
                reason,
                missing: 'details',
                question: 'How?',
              }),
      })
      const result = await createRequest(deps, ALICE, request())
      expect('planId' in result).toBe(reason === 'several_changes')
      expect(world.issues.length).toBe(reason === 'several_changes' ? 0 : 1)
    },
  )
  it('files retained steps once and accepts the whole request after the last shipment', async () => {
    const { deps, world, work, draft } = await drafted()
    await savePlanItems(getDb(), draft.id, [{ ...draft.items[0], title: 'Edited' }, draft.items[1]])
    await expect(
      createPlanIssues(work, draft.id, { start: true, approved: draft.items }),
    ).rejects.toThrow('steps have changed')
    expect(world.issues).toEqual([])
    expect(await createPlanIssues(work, draft.id, { start: true })).toEqual({
      created: [100, 101],
      failure: null,
    })
    expect(world.issues.map((i) => i.title)).toEqual(['Edited', 'Import'])
    expect(world.issues.every((i) => i.labels.includes('factory'))).toBe(true)
    const day = 86_400_000
    const now = Date.now()
    await getDb()
      .update(businessRequest)
      .set({ createdAt: new Date(now - 4 * day) })
      .where(eq(businessRequest.planId, draft.id))
    const first = await aTask(100, [
      { stage: 'released', at: new Date(now - 2 * day), detail: { tag: 'v1.0.0' } },
    ])
    expect(await cardsOf(ALICE)).toMatchObject([
      { column: 'queued', plan: { total: 2, filed: 2, live: 1 } },
    ])
    await expect(reviewLive(deps, ALICE, first, { kind: 'accept' })).rejects.toThrow('whole live')
    const second = await aTask(101, [
      { stage: 'released', at: new Date(now - day), detail: { tag: 'v1.0.1' } },
    ])
    await getDb()
      .insert(agentRun)
      .values(
        [first, second].map((taskId, i) => ({
          taskId,
          role: 'builder' as const,
          harness: 'h',
          attempt: 1,
          durationMs: 1,
          ok: true,
          costUsd: i + 1,
        })),
      )
    const board = await businessBoard(getDb(), ALICE)
    expect(board.cards).toMatchObject([
      { column: 'to_accept', taskId: first, plan: { total: 2, live: 2 } },
    ])
    expect(board.metrics).toMatchObject({ live: 1, open: 0, requestToLive: { medianMs: 3 * day } })
    expect(board.metrics).not.toHaveProperty('costPerRequest')
    expect((await businessBoard(getDb(), VIEWER)).metrics).not.toHaveProperty('costPerRequest')
    expect((await businessBoard(getDb(), PM)).metrics.costPerRequest?.meanUsd).toBeCloseTo(3.5)
    await expect(reviewLive(deps, ALICE, second, { kind: 'accept' })).rejects.toThrow('whole live')
    await reviewLive(deps, ALICE, first, { kind: 'accept' })
    expect((await cardsOf(ALICE))[0].review?.kind).toBe('accepted')
    expect((await businessBoard(getDb(), OWNER)).metrics.costPerRequest?.meanUsd).toBeCloseTo(3.5)
  })
  async function shippedPlan() {
    const { deps, world, work, draft } = await drafted()
    await createPlanIssues(work, draft.id, { start: true })
    const ship = (n: number) => aTask(n, [{ stage: 'released', detail: { tag: 'v1' } }])
    const first = await ship(100)
    await ship(101)
    await ship(102)
    return { deps, world, first }
  }
  it('keeps a retry on its own step while another needs an answer and after all steps ship', async () => {
    const { first } = await shippedPlan()
    const db = getDb()
    const [second] = await db.select().from(task).where(eq(task.issueNumber, 101))
    const pending = await aQuestion(second.id, { answer: 'Earlier', answeredAt: new Date() })
    await db.insert(requestAnswer).values({ questionId: pending.id, actor: ALICE.actor })
    const retry = { taskId: second.id, questionId: pending.id }
    expect((await cardsOf(ALICE))[0]).toMatchObject({
      column: 'to_accept',
      taskId: first,
      unpostedAnswer: retry,
    })
    await db.update(task).set({ stage: 'waiting' }).where(eq(task.issueNumber, 102))
    const [third] = await db.select().from(task).where(eq(task.issueNumber, 102))
    const q = await aQuestion(third.id)
    expect((await cardsOf(ALICE))[0]).toMatchObject({
      column: 'needs_answer',
      taskId: third.id,
      question: { id: q.id },
      unpostedAnswer: retry,
    })
  })
  const change = { kind: 'changes', note: 'Add navigation' } as const
  it('preserves the requester and request kind on a plan follow-up', async () => {
    const { deps, first } = await shippedPlan()
    await reviewLive(deps, PM, first, change)
    // The plan sent back for changes is shown inside its follow-up, not on its own (#1858).
    expect(await cardsOf(ALICE)).toMatchObject([
      { issueNumber: 103, column: 'queued', followUpOf: { issueNumber: null, versions: ['v1'] } },
    ])
    expect(
      (await getDb().select().from(businessRequest).where(eq(businessRequest.issueNumber, 103)))[0],
    ).toMatchObject({ personId: 1, kind: 'bug' })
  })
  it('excludes known step issues when reconciling an unanswered follow-up', async () => {
    const { deps, world, first } = await shippedPlan()
    world.create = 'drop'
    await expect(reviewLive(deps, ALICE, first, change)).rejects.toThrow('fetch failed')
    later(world)
    world.create = 'ok'
    expect(await reviewLive(deps, ALICE, first, change)).toMatchObject({ number: 103 })
  })
  it('refuses to adopt a filed sibling as a follow-up', async () => {
    const { deps, world, first } = await shippedPlan()
    world.create = 'lose_answer'
    await expect(reviewLive(deps, ALICE, first, change)).rejects.toThrow('socket')
    world.issues[3].number = 101
    later(world)
    await expect(reviewLive(deps, ALICE, first, change)).rejects.toThrow('Cannot tell')
  })
  it('groups an identified delivery before a lost filing response is retried', async () => {
    const { work, draft, world, deps } = await drafted()
    world.create = 'lose_answer'
    await createPlanIssues(work, draft.id, { start: true })
    const issue = world.issues[0]
    vi.stubEnv('GITHUB_APP_BOT_USER_ID', String(APP))
    try {
      const result = await recordDelivery(getDb(), {
        deliveryId: 'step',
        event: 'issues',
        payload: {
          repository: { full_name: issue.repo },
          action: 'opened',
          issue: { ...issue, user: { id: APP }, labels: [{ name: 'factory' }] },
        },
      })
      if (result.status !== 'task_created') throw Error(result.status)
      const taskId = result.taskId
      await getDb().update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
      await getDb()
        .insert(stageEvent)
        .values({ taskId, stage: 'released', detail: { tag: 'v1' } })
      for (const subject of [OWNER, PM, VIEWER, ALICE]) {
        const board = await businessBoard(getDb(), subject)
        expect(board.cards).toHaveLength(1)
        expect(board.cards[0].plan).toMatchObject({ filed: 1, live: 1, total: 3 })
        expect(board.metrics).toMatchObject({ open: 1, live: 0 })
      }
      await expect(reviewLive(deps, PM, taskId, { kind: 'accept' })).rejects.toThrow('whole live')
      world.create = 'ok'
      expect((await createPlanIssues(work, draft.id, { start: true })).created).toEqual([101, 102])
      expect(world.issues).toHaveLength(3)
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('refuses a recovered marker on a different filed step', async () => {
    const { work, draft, world } = await drafted()
    const create = work.issues.createIssue
    work.issues.createIssue = async (...args) => {
      if (world.issues.length === 1) world.create = 'lose_answer'
      return create(...args)
    }
    await createPlanIssues(work, draft.id, { start: true })
    world.issues[1].number = 100
    const retry = await createPlanIssues(work, draft.id, { start: true })
    expect(retry.created).toEqual([])
    expect(retry.failure).toMatch(/already linked/)
    expect((await requestPlan(getDb(), OWNER, draft.id)).items.map((i) => i.issueNumber)).toEqual([
      100,
      null,
      null,
    ])
  })
  it.each(['wrong author', 'quoted marker', 'already linked'])(
    'does not adopt a step delivery with %s',
    async (reason) => {
      const { work, draft, world } = await drafted()
      world.create = 'lose_answer'
      await createPlanIssues(work, draft.id, { start: true })
      const issue = world.issues[0]
      if (reason === 'already linked')
        await getDb().insert(businessRequest).values({
          submissionId: nextSubmission(),
          repository: issue.repo,
          issueNumber: issue.number,
          kind: 'bug',
          title: 'Other',
          digest: 'other',
        })
      vi.stubEnv('GITHUB_APP_BOT_USER_ID', String(APP))
      try {
        await recordDelivery(getDb(), {
          deliveryId: 'other',
          event: 'issues',
          payload: {
            repository: { full_name: issue.repo },
            action: 'opened',
            issue: {
              ...issue,
              body: issue.body + (reason === 'quoted marker' ? '\nMore' : ''),
              user: { id: reason === 'wrong author' ? OTHER_BOT : APP },
              labels: [{ name: 'factory' }],
            },
          },
        })
        expect((await requestPlan(getDb(), OWNER, draft.id)).items[0].issueNumber).toBeNull()
      } finally {
        vi.unstubAllEnvs()
      }
    },
  )
  it('keeps a step claim that expires during the recovery read', async () => {
    const { work, draft, world } = await drafted()
    world.create = 'lose_answer'
    await createPlanIssues(work, draft.id, { start: true })
    world.create = 'ok'
    const [step] = await getDb().select().from(planItem).where(eq(planItem.id, draft.items[0].id))
    const start = step.filingAt!.getTime()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(start + CLAIM_WAIT_MS - 1)
      const stale = {
        ...work,
        recovery: {
          botUserId: APP,
          listIssuesSince: async () => {
            vi.setSystemTime(start + CLAIM_WAIT_MS + 1)
            return []
          },
        },
      }
      const retry = await createPlanIssues(stale, draft.id, { start: true })
      expect(retry.failure).toMatch(/still unconfirmed/)
      expect(world.issues).toHaveLength(1)
      expect((await createPlanIssues(work, draft.id, { start: true })).created).toEqual([
        100, 101, 102,
      ])
      expect(world.issues).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not post twice when a delivery commits during retry reconciliation', async () => {
    const { work, draft, world } = await drafted()
    world.create = 'lose_answer'
    await createPlanIssues(work, draft.id, { start: true })
    await getDb()
      .update(planItem)
      .set({ filingAt: new Date(Date.now() - CLAIM_WAIT_MS - 1000) })
      .where(eq(planItem.id, draft.items[0].id))
    world.create = 'ok'
    work.recovery = {
      botUserId: APP,
      listIssuesSince: async () => {
        await getDb()
          .update(planItem)
          .set({ issueNumber: 100, started: true, filingAt: null })
          .where(eq(planItem.id, draft.items[0].id))
        return []
      },
    }
    await createPlanIssues(work, draft.id, { start: true })
    expect(world.issues).toHaveLength(3)
    expect((await requestPlan(getDb(), OWNER, draft.id)).items.map((i) => i.issueNumber)).toEqual([
      100, 101, 102,
    ])
  })
  it.each([true, false])(
    'recovers the original start choice (%s) when retrying with another choice',
    async (start) => {
      const { work, draft, world } = await drafted()
      world.create = 'lose_answer'
      await createPlanIssues(work, draft.id, { start })
      world.create = 'ok'
      await createPlanIssues(work, draft.id, { start: !start })
      expect((await requestPlan(getDb(), OWNER, draft.id)).items.map((i) => i.started)).toEqual([
        start,
        !start,
        !start,
      ])
      expect(world.issues).toHaveLength(3)
    },
  )
  it('starts a recovered unlabelled issue on a Requests retry without filing it twice', async () => {
    const { work, draft, world } = await drafted()
    world.create = 'lose_answer'
    await createPlanIssues(work, draft.id, { start: false })
    world.create = 'ok'
    const add = vi.spyOn(work.issues, 'addLabels')
    await createPlanIssues(work, draft.id, { start: true, approved: draft.items })
    expect(add).toHaveBeenCalledWith(draft.repository, expect.any(String), 100, ['factory'])
    expect(world.issues.map((i) => i.number)).toEqual([100, 101, 102])
    expect(world.issues.slice(1).every((i) => i.labels.includes('factory'))).toBe(true)
    expect((await requestPlan(getDb(), ALICE, draft.id)).items.every((i) => i.started)).toBe(true)
  })
  it('resumes a partially filed request without duplicating steps', async () => {
    const { world, work, draft } = await drafted()
    const create = work.issues.createIssue
    work.issues.createIssue = async (...args) => {
      if (world.issues.length === 1) world.create = 'lose_answer'
      return create(...args)
    }
    expect((await createPlanIssues(work, draft.id, { start: true })).created).toEqual([100])
    expect((await cardsOf(VIEWER))[0].plan).toMatchObject({
      total: 3,
      filed: 1,
      confirmed: true,
      canOpen: false,
      steps: [{ title: 'Export' }],
    })
    await expect(savePlanItems(getDb(), draft.id, [])).rejects.toThrow('already been confirmed')
    world.create = 'ok'
    world.issues[1].body = appendToIssueBody(world.issues[1].body, '## Scope decision')
    work.issues.createIssue = create
    expect((await createPlanIssues(work, draft.id, { start: true })).created).toEqual([101, 102])
    expect(world.issues).toHaveLength(3)
    expect((await cardsOf(ALICE))[0].plan).toMatchObject({ total: 3, filed: 3, live: 0 })
  })
})
