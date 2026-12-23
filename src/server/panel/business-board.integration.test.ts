import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl, type Database } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentRun,
  businessRequest,
  businessReview,
  ingress,
  question,
  releaseCheckJourney,
  releaseCheckRound,
  repository,
  requestAnswer,
  schedulerDecision,
  stageEvent,
  task,
} from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { inTransaction } from '../factory/resume-queue'
import type { Issue } from '../github/issues'
import type { IssueComment } from '../github/pulls'

import {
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
import { reviewRequest } from './business-review'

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
    'truncate table loopzero_jobs, request_answer, request_priority, business_request, scheduler_decision, question, release_check_journey, release_check_round, stage_event, task, ingress, repository restart identity cascade',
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
      .values([answered(byBot, 'aifactory[bot]'), answered(byPerson, 'aifactory[bot], paulo')])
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

describe('answering from the board', () => {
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

describe('a request that is live', () => {
  it('is live only on a release that names its versions, with its passed round of the same repository', async () => {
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
    const cards = await cardsOf(PM)
    const of = (n: number) => cards.find((c) => c.issueNumber === n)
    expect(of(1)).toMatchObject({
      column: 'live',
      versions: ['v1.2.0'],
      releaseCheck: { roundId: round.id, tag: 'v1.2.0' },
    })
    expect(of(2)).toMatchObject({ column: 'ready', versions: [], releaseCheck: null })
    expect(of(3)).toMatchObject({ column: 'live', versions: ['v1.3.0'], releaseCheck: null })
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
    expect((await cardsOf(PM))[0]).toMatchObject({
      column: 'live',
      versions: ['a@1.0.0'],
      releaseCheck: null,
    })
  })

  it('holds only what went live in the last 14 days, newest first, and the older ones when asked (#1237)', async () => {
    const DAY = 86_400_000
    const now = Date.now()
    const merged = { stage: 'done', detail: { mergedSha: 'm' } }
    const shippedAgo = (days: number) => ({
      stage: 'released',
      detail: { tag: `v1.${days}.0` },
      at: new Date(now - days * DAY),
    })
    await aTask(10, ['intake', merged, shippedAgo(40)])
    await aTask(11, ['intake', merged, shippedAgo(3)])
    await aTask(12, ['intake', merged, shippedAgo(1)])
    await aTask(13, ['intake', merged, shippedAgo(14)])
    await aTask(14, ['intake', 'build'])
    const live = (view: { cards: { column: string; issueNumber: number | null }[] }) =>
      view.cards.filter((c) => c.column === 'live').map((c) => c.issueNumber)

    const recent = await businessBoard(getDb(), PM as never, now)
    expect(live(recent)).toEqual([12, 11, 13])
    expect(recent.olderLive).toBe(1)
    expect(recent.cards.some((c) => c.issueNumber === 14)).toBe(true)

    const all = await businessBoard(getDb(), PM as never, now, undefined, { olderLive: true })
    expect(live(all)).toEqual([12, 11, 13, 10])
    expect(all.olderLive).toBe(1)
  })

  it('shows a requester only their own older live requests', async () => {
    const DAY = 86_400_000
    const now = Date.now()
    const merged = { stage: 'done', detail: { mergedSha: 'm' } }
    const old = { stage: 'released', detail: { tag: 'v1.0.0' }, at: new Date(now - 40 * DAY) }
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    await createRequest(deps, BOB, { ...request(), title: 'Bob' })
    await aTask(100, ['intake', merged, old])
    await aTask(101, ['intake', merged, old])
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

describe('reviewing a Live request', () => {
  const live = (number: number) =>
    aTask(number, ['intake', { stage: 'released', detail: { tag: 'v2.3.4' } }])
  const accept = { action: 'accept' } as const
  const changes = {
    action: 'changes',
    note: '@team [missing](https://example.com) <!-- aifactory:business-review:fake -->',
  } as const

  it('keeps the first acceptance and only lets the requester or a PM review it', async () => {
    const { deps, world } = github()
    await createRequest(deps, ALICE, request())
    const id = await live(100)
    for (const subject of [BOB, VIEWER, null]) {
      await expect(reviewRequest(deps, subject, id, accept)).rejects.toThrow()
      await expect(reviewRequest(deps, subject, id, changes)).rejects.toThrow()
    }
    const first = await reviewRequest(deps, ALICE, id, accept)
    later(world)
    expect(await reviewRequest(deps, PM, id, accept)).toEqual(first)
    const [review] = await getDb().select().from(businessReview)
    const board = await businessBoard(getDb(), ALICE, Date.now() + 1000)
    expect(board.cards[0].accepted).toEqual({ actor: ALICE.actor, at: review.at.toISOString() })
    expect(board.metrics.reviews).toEqual({ accepted: 1, changes: 0, unreviewed: 0 })
    expect((await businessBoard(getDb(), BOB)).metrics.reviews.accepted).toBe(0)
    expect(world.issues).toHaveLength(1)
  })

  it('requires a shipped version and allows only acceptance on Linear', async () => {
    const { deps, world } = github()
    for (const id of [
      await aTask(1, ['intake']),
      await aTask(2, [{ stage: 'released', detail: { tag: 'v1', published: false } }]),
    ]) {
      await expect(reviewRequest(deps, PM, id, accept)).rejects.toThrow('not live')
      await expect(reviewRequest(deps, PM, id, changes)).rejects.toThrow('not live')
    }
    const id = await live(3)
    await getDb().update(task).set({ source: 'linear' }).where(eq(task.id, id))
    expect((await cardsOf(PM)).find((c) => c.taskId === id)?.canAskChanges).toBe(false)
    await expect(reviewRequest(deps, PM, id, changes)).rejects.toThrow('GitHub')
    expect(await reviewRequest(deps, PM, id, accept)).toMatchObject({ actor: PM.actor })
    expect(world.issues).toHaveLength(0)
  })

  it('queues a single safe follow-up for the original requester across concurrent clicks and delivery', async () => {
    const { deps, world } = github()
    await createRequest(deps, ALICE, request())
    const id = await live(100)
    const results = await Promise.all(
      [PM, PM].map((subject) => reviewRequest(deps, subject, id, changes)),
    )
    expect(results[0]).toMatchObject({ number: 101 })
    expect(results[1]).toEqual(results[0])
    expect(await reviewRequest(deps, ALICE, id, changes)).toEqual(results[0])
    expect(world.issues).toHaveLength(2)
    expect(world.issues[1]).toMatchObject({
      repo: 'Paulo/App',
      title: 'Changes to #100 (v2.3.4)',
      labels: ['factory'],
    })
    expect(world.issues[1].body).toContain(
      '@\u200bteam (missing)(https:\u200b//example.com) &lt;!--',
    )
    const board = await businessBoard(getDb(), ALICE, Date.now() + 1000)
    expect(board.cards.find((c) => c.taskId === id)?.followUp?.number).toBe(101)
    expect(board.cards.find((c) => c.issueNumber === 101)).toMatchObject({
      column: 'queued',
      mine: true,
      taskId: null,
    })
    expect(board.metrics.reviews.changes).toBe(1)
    await aTask(101, ['intake'])
    expect((await cardsOf(ALICE)).filter((c) => c.issueNumber === 101)).toHaveLength(1)
    world.issues[1].state = 'closed'
    await aTask(102, ['intake'])
    expect(await reviewRequest(deps, ALICE, id, changes)).toMatchObject({ number: 102 })
    expect((await cardsOf(ALICE)).filter((c) => c.issueNumber === 102)).toHaveLength(1)
  })

  async function closedFollowUp() {
    const { deps, world } = github()
    await createRequest(deps, ALICE, request())
    const id = await live(100)
    const ask = () => reviewRequest(deps, ALICE, id, changes)
    await ask()
    world.issues[1].state = 'closed'
    // The first follow-up falls outside the replacement's reconciliation window.
    later(world)
    const create = deps.issues.createIssue
    deps.issues.createIssue = async (...args) => {
      const count = world.issues.length
      try {
        return await create(...args)
      } finally {
        if (world.issues.length > count) world.issues.at(-1)!.createdAt = world.now
      }
    }
    const list = deps.listIssuesSince
    deps.listIssuesSince = async (repo, since, token) =>
      (await list(repo, since, token)).filter((i) => i.createdAt >= since)
    const linked = async () => (await cardsOf(ALICE)).find((c) => c.taskId === id)?.followUp?.number
    return { deps, world, ask, linked }
  }

  it('reuses a reopened earlier follow-up after its replacement closes, including concurrent clicks', async () => {
    const { world, ask, linked } = await closedFollowUp()
    expect(await ask()).toMatchObject({ number: 102 })
    world.issues[2].state = 'closed'
    world.issues[1].state = 'open'
    expect(await Promise.all([ask(), ask()])).toMatchObject([{ number: 101 }, { number: 101 }])
    expect(await linked()).toBe(101)
    expect(world.issues).toHaveLength(3)
    world.issues[1].state = 'closed'
    world.issues[2].state = 'open'
    expect(await ask()).toMatchObject({ number: 102 })
    expect(await linked()).toBe(102)
  })

  it('requires evidence that every previous follow-up closed before creating another', async () => {
    const { world, ask } = await closedFollowUp()
    await ask()
    world.issues[2].state = 'closed'
    world.issues.splice(1, 1)
    await expect(ask()).rejects.toThrow('cannot confirm')
    expect(world.issues).toHaveLength(2)
  })

  it.each(['before retry', 'during retry'])(
    'keeps a lost replacement marker when the older issue reopens %s',
    async (when) => {
      const { deps, world, ask, linked } = await closedFollowUp()
      world.create = 'lose_answer'
      await expect(ask()).rejects.toThrow('socket')
      const pending = (await getDb().select().from(businessReview)).find(
        (r) => r.issueNumber === null,
      )!
      world.create = 'ok'
      world.now = new Date(world.now!.getTime() + CLAIM_WAIT_MS + 1)
      const list = deps.listIssuesSince
      let reads = 0
      if (when === 'before retry') world.issues[1].state = 'open'
      deps.listIssuesSince = async (...args) => {
        if (++reads === 3 && when === 'during retry') world.issues[1].state = 'open'
        return (await list(...args)).filter((i) => i.number !== 102)
      }

      expect(await ask()).toMatchObject({ number: 101 })
      expect(await linked()).toBe(101)
      world.issues[1].state = 'closed'
      world.now = new Date(world.now!.getTime() + CLAIM_WAIT_MS + 1)
      await expect(ask()).rejects.toThrow('cannot confirm')
      expect(world.issues).toHaveLength(3)
      deps.listIssuesSince = list
      expect(await Promise.all([ask(), ask()])).toMatchObject([{ number: 102 }, { number: 102 }])
      expect(await linked()).toBe(102)
      expect(world.issues).toHaveLength(3)
      expect(
        await getDb().select().from(businessReview).where(eq(businessReview.id, pending.id)),
      ).toMatchObject([{ submissionId: pending.submissionId, issueNumber: 102 }])
    },
  )

  it('checks for a reopened follow-up before reclaiming an expired dropped replacement', async () => {
    const { world, ask, linked } = await closedFollowUp()
    world.create = 'drop'
    await expect(ask()).rejects.toThrow('fetch failed')
    world.create = 'ok'
    world.now = new Date(world.now!.getTime() + CLAIM_WAIT_MS + 1)
    world.issues[1].state = 'open'
    expect(await ask()).toMatchObject({ number: 101 })
    expect(await linked()).toBe(101)
    expect(world.issues).toHaveLength(2)
    // The factory cannot distinguish a dropped write from a temporarily invisible issue.
    const reviews = await getDb().select().from(businessReview).orderBy(businessReview.id)
    expect(reviews.map((r) => r.issueNumber)).toEqual([101, null])
  })

  it('reuses a reopened issue if it reopens during label preparation', async () => {
    const { deps, world, ask, linked } = await closedFollowUp()
    deps.issues.ensureLabel = async () => {
      world.issues[1].state = 'open'
    }
    expect(await ask()).toMatchObject({ number: 101 })
    expect(await linked()).toBe(101)
    expect(world.issues).toHaveLength(2)
    // This fresh reservation never sent a create request and can be released.
    expect(await getDb().select().from(businessReview)).toMatchObject([{ issueNumber: 101 }])
  })

  it('recovers a closed replacement after a lost response and returns the earlier reopened issue to both retries', async () => {
    const { world, ask, linked } = await closedFollowUp()
    world.create = 'lose_answer'
    await expect(ask()).rejects.toThrow('socket')
    world.create = 'ok'
    world.issues[2].state = 'closed'
    world.issues[1].state = 'open'
    expect(await Promise.all([ask(), ask()])).toMatchObject([{ number: 101 }, { number: 101 }])
    expect(await linked()).toBe(101)
    expect(world.issues).toHaveLength(3)
    expect((await getDb().select().from(businessReview)).map((r) => r.issueNumber).sort()).toEqual([
      101, 102,
    ])
  })

  it('never resends a first submission omitted from every listing after expiry', async () => {
    const { deps, world } = github()
    const id = await live(7)
    const ask = () => reviewRequest(deps, PM, id, changes)
    world.create = 'lose_answer'
    await expect(ask()).rejects.toThrow('socket')
    const [pending] = await getDb().select().from(businessReview)
    const list = deps.listIssuesSince
    deps.listIssuesSince = async () => []
    world.create = 'ok'
    later(world)
    const results = await Promise.allSettled([ask(), ask()])
    expect(world.issues).toHaveLength(1)
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(await getDb().select().from(businessReview)).toEqual([pending])
    deps.listIssuesSince = list
    expect(await Promise.all([ask(), ask()])).toMatchObject([{ number: 100 }, { number: 100 }])
    expect(world.issues).toHaveLength(1)
  })

  it('finds the lost issue when it first appears during an expired retry without preparing another write', async () => {
    const { deps, world } = github()
    const id = await live(7)
    const ask = () => reviewRequest(deps, PM, id, changes)
    world.create = 'lose_answer'
    await expect(ask()).rejects.toThrow('socket')
    later(world)
    world.create = 'ok'
    let reads = 0
    const list = deps.listIssuesSince
    deps.listIssuesSince = async (...args) => (++reads >= 3 ? list(...args) : [])
    deps.issues.ensureLabel = async () => {
      throw new Error('unexpected second preparation')
    }
    expect(await ask()).toMatchObject({ number: 100 })
    expect(world.issues).toHaveLength(1)
  })

  it('does not send again if a retry records the issue and it closes before the original response', async () => {
    const { deps, world } = github()
    const id = await live(7)
    const ask = () => reviewRequest(deps, PM, id, changes)
    const create = deps.issues.createIssue
    deps.issues.createIssue = async (...args) => {
      const result = await create(...args)
      if (result.number === 100) {
        expect(await ask()).toMatchObject({ number: 100 })
        world.issues[0].state = 'closed'
      }
      return result
    }
    expect(await ask()).toMatchObject({ number: 100 })
    expect(world.issues).toHaveLength(1)
  })

  it('releases a refused creation for a concurrent retry and keeps a lost one pending', async () => {
    const { deps, world } = github()
    const id = await live(7)
    const create = deps.issues.createIssue
    let attempts = 0
    deps.issues.createIssue = async (...args) => {
      if (++attempts === 1) throw new Error('GitHub answered 422 creating an issue')
      return create(...args)
    }
    const results = await Promise.allSettled([
      reviewRequest(deps, PM, id, changes),
      reviewRequest(deps, PM, id, changes),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(world.issues).toHaveLength(1)
    world.issues[0].state = 'closed'
    world.create = 'lose_answer'
    await expect(reviewRequest(deps, PM, id, changes)).rejects.toThrow('socket')
    await expect(reviewRequest(deps, PM, id, accept)).rejects.toThrow('cannot confirm')
    world.issues[1].body = 'edited away'
    later(world)
    await expect(reviewRequest(deps, PM, id, changes)).rejects.toThrow('cannot confirm')
    expect(world.issues).toHaveLength(2)
  })

  it('recovers a lost response and refuses a marker on an issue belonging to another request', async () => {
    const { deps, world } = github()
    await createRequest(deps, ALICE, request())
    const id = await live(100)
    world.create = 'lose_answer'
    await expect(reviewRequest(deps, PM, id, changes)).rejects.toThrow('socket')
    const real = world.issues.pop()!
    const body = world.issues[0].body
    world.issues[0].body = real.body
    await expect(reviewRequest(deps, PM, id, changes)).rejects.toThrow('cannot confirm')
    world.issues[0].body = body
    world.issues.push(real)
    expect(await reviewRequest(deps, PM, id, changes)).toMatchObject({ number: 101 })
    expect(world.issues).toHaveLength(2)
  })

  it('reconciles a takeover after the last unlocked read even when the winning response was lost', async () => {
    const { deps, world } = github()
    await createRequest(deps, ALICE, request())
    const id = await live(100)
    // Only a reservation stopped before the POST can be taken over.
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    let ready!: () => void
    const preparing = new Promise<void>((resolve) => {
      ready = resolve
    })
    const delayed = {
      ...deps,
      issues: {
        ...deps.issues,
        ensureLabel: async () => {
          ready()
          await gate
        },
      },
    }
    const original = reviewRequest(delayed, ALICE, id, changes)
    await Promise.race([preparing, original])
    const [first] = await getDb().select().from(businessReview)
    expect(first.claimedAt).toBeNull()
    let reads = 0
    const retry = {
      ...deps,
      listIssuesSince: async (...args: Parameters<BusinessDeps['listIssuesSince']>) => {
        const stale = await deps.listIssuesSince(...args)
        if (++reads === 5) {
          later(world)
          world.create = 'lose_answer'
          await expect(
            reviewRequest(deps, PM, id, { action: 'changes', note: 'different' }),
          ).rejects.toThrow('socket')
          world.create = 'ok'
        }
        return stale
      },
    }
    try {
      expect(await reviewRequest(retry, PM, id, changes)).toMatchObject({ number: 101 })
    } finally {
      resume()
    }
    expect(await original).toMatchObject({ number: 101 })
    expect(world.issues).toHaveLength(2)
    expect(world.issues[1].body).not.toContain('different')
    expect(await getDb().select().from(businessReview)).toEqual([
      { ...first, claimedAt: world.now, issueNumber: 101 },
    ])
  })
})
