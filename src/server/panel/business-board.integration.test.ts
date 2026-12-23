import { eq, isNull } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl, type Database } from '../db'
import { storageFromUrl } from '../db/config'
import {
  businessRequest,
  ingress,
  question,
  releaseCheckJourney,
  releaseCheckRound,
  repository,
  requestAnswer,
  requestReview,
  schedulerDecision,
  stageEvent,
  task,
} from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { inTransaction } from '../factory/resume-queue'
import type { Issue } from '../github/issues'
import type { IssueComment } from '../github/pulls'

import {
  acceptRequest,
  answerRequest,
  askForChanges,
  boardAnswerMarker,
  businessBoard,
  businessRound,
  CLAIM_WAIT_MS,
  createRequest,
  followUpSubmission,
  requestMarker,
  setPriority,
  settleRequest,
  type BusinessDeps,
} from './business-board'

const OWNER = { id: 'owner', role: 'owner', actor: 'owner:token' }
const PM = { id: 'person:7', role: 'pm', person: 7, actor: 'person:7' }
const ALICE = { id: 'person:1', role: 'requester', person: 1, actor: 'person:1' }
const BOB = { id: 'person:2', role: 'requester', person: 2, actor: 'person:2' }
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

/**
 * A database that loses its connection when it records the issue GitHub opened (an `update` that sets
 * `issueNumber`), in a transaction too, as a dropped connection after GitHub answered would. Every other write goes.
 */
function failingRecords(db: Database): Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'update')
        return (table: never) => {
          const builder = target.update(table)
          return new Proxy(builder, {
            get(b, p) {
              if (p === 'set')
                return (values: Record<string, unknown>) => {
                  if ('issueNumber' in values) throw new Error('the connection was lost')
                  return b.set(values as never)
                }
              const value = Reflect.get(b, p, b) as unknown
              return typeof value === 'function' ? (value as () => unknown).bind(b) : value
            },
          })
        }
      if (property === 'transaction')
        return (run: (tx: Database) => Promise<unknown>) =>
          target.transaction((tx) => run(failingRecords(tx as unknown as Database)))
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
    /** Set, the next token waits for it before GitHub gives it; called when that token is asked for. */
    tokenGate: undefined as Promise<void> | undefined,
    onToken: undefined as (() => void) | undefined,
    /** Set, the next list of issues is taken when asked and answered only once it opens; called when asked. */
    listGate: undefined as Promise<void> | undefined,
    onList: undefined as (() => void) | undefined,
    failLabelAfter: Infinity,
    /** Unset is the clock; set, it is a time past a claim's wait. */
    now: undefined as Date | undefined,
    /** Set, an issue waits for it before GitHub opens it. */
    createGate: undefined as Promise<void> | undefined,
    /** Set, GitHub's answer for an issue it opened waits for it. */
    answerGate: undefined as Promise<void> | undefined,
    /** Called when GitHub opened an issue, before its answer. */
    onOpened: undefined as (() => void) | undefined,
    /** Called when GitHub is asked for an issue, before it opens it. */
    onCreate: undefined as (() => void) | undefined,
    /** What GitHub says of each issue's state; an issue it was not told of is open. */
    states: {} as Record<number, 'open' | 'closed' | undefined>,
  }
  const deps: BusinessDeps = {
    db: getDb(),
    github: {
      installationToken: async () => {
        const gate = world.tokenGate
        world.tokenGate = undefined
        if (gate) {
          world.onToken?.()
          await gate
        }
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
        world.onCreate?.()
        await world.createGate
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
        world.onOpened?.()
        await world.answerGate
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
    listIssuesSince: async (repo) => {
      const listed = world.issues
        .filter((i) => i.repo.toLowerCase() === repo.toLowerCase())
        .map((i) => ({ ...i, createdAt: i.createdAt ?? new Date() }))
      const gate = world.listGate
      world.listGate = undefined
      if (gate) {
        world.onList?.()
        await gate
      }
      return listed
    },
    readIssueState: async (_repo, n) => (n in world.states ? world.states[n] : 'open'),
    botUserId: APP,
    inTransaction,
    answerTtlMs: 7 * 86_400_000,
    now: () => world.now ?? new Date(),
  }
  return { world, deps }
}

/** The `issues` delivery of an issue, then the task it made, with its stages in order. */
type Event = { stage: string; detail?: Record<string, unknown> }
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
      .values({ taskId: t.id, stage: e.stage as never, detail: e.detail ?? null })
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
      createRequest({ ...deps, db: failingRecords(getDb()) }, ALICE, one),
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

describe('reviewing a live request (#1194)', () => {
  const merged = { stage: 'done', detail: { mergedSha: 'm' } }
  const live = { stage: 'released', detail: { tag: 'v1.2.0' } }
  /** Alice's request, #100, live in v1.2.0. */
  async function aliceLive(deps: BusinessDeps) {
    await createRequest(deps, ALICE, { ...request(), kind: 'feature' })
    return aTask(100, ['intake', merged, live])
  }

  it('lets the requester accept their own live request once, and shows who and when', async () => {
    const { deps } = github()
    const taskId = await aliceLive(deps)
    await expect(acceptRequest(deps, BOB, taskId)).rejects.toThrow('no such request')
    const first = await acceptRequest(deps, ALICE, taskId)
    expect(first).toMatchObject({ taskId, actor: 'person:1' })
    expect(await acceptRequest(deps, PM, taskId)).toEqual(first)
    expect(await getDb().select().from(requestReview)).toHaveLength(1)
    expect((await cardsOf(ALICE)).find((c) => c.taskId === taskId)).toMatchObject({
      column: 'live',
      review: 'accepted',
      acceptance: { by: 'person:1', at: first.at },
    })
  })

  it('refuses a request that is not live', async () => {
    const { deps } = github()
    await createRequest(deps, ALICE, request())
    const taskId = await aTask(100, ['intake', merged])
    await expect(acceptRequest(deps, ALICE, taskId)).rejects.toThrow('only a live request')
    await expect(askForChanges(deps, PM, taskId, 'more')).rejects.toThrow('only a live request')
    const failed = await aTask(101, [
      'intake',
      merged,
      { stage: 'released', detail: { releaseError: 'x' } },
    ])
    await expect(acceptRequest(deps, OWNER, failed)).rejects.toThrow('only a live request')
  })

  it('files one follow-up naming the issue and its version, with the note made inert, for the requester', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    await expect(askForChanges(deps, BOB, taskId, 'mine')).rejects.toThrow('no such request')
    // A PM asks on Alice's request: the follow-up is still Alice's.
    const asked = await askForChanges(deps, PM, taskId, 'The PDF needs @team and [a](https://x.y)')
    expect(asked).toMatchObject({ existing: false, followUp: { number: 101 } })
    const issue = world.issues[1]
    expect(issue.labels).toEqual(['factory', 'feature'])
    expect(issue.title).toContain('#100')
    expect(issue.body).toContain('Follow-up of #100, released in v1.2.0')
    expect(issue.body).not.toContain('@team')
    expect(issue.body).not.toContain('[a]')
    const [followUp] = await getDb()
      .select()
      .from(businessRequest)
      .where(eq(businessRequest.followUpOf, taskId))
    expect(followUp).toMatchObject({ personId: 1, issueNumber: 101 })
    const cards = await cardsOf(ALICE)
    expect(cards.find((c) => c.taskId === taskId)).toMatchObject({
      review: 'changes_requested',
      followUps: [{ issueNumber: 101, url: 'https://github.com/Paulo/App/issues/101' }],
    })
    expect(cards.find((c) => c.issueNumber === 101)).toMatchObject({
      column: 'queued',
      mine: true,
    })

    // Asked again while it is open, from the same card: the open follow-up, never a second.
    expect(await askForChanges(deps, ALICE, taskId, 'and more')).toMatchObject({
      existing: true,
      followUp: { number: 101 },
    })
    expect(world.issues).toHaveLength(2)
    // GitHub does not say: nothing is filed.
    world.states[101] = undefined
    await expect(askForChanges(deps, ALICE, taskId, 'again')).rejects.toThrow('did not say')
    // Once it closed, a new one is filed.
    world.states[101] = 'closed'
    expect(await askForChanges(deps, ALICE, taskId, 'again')).toMatchObject({
      existing: false,
      followUp: { number: 102 },
    })
    expect(await getDb().select().from(requestReview)).toHaveLength(2)
  })

  it('answers two asks at once with the one follow-up the first opened', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    let open!: () => void
    world.createGate = new Promise((done) => (open = done))
    let asked!: () => void
    const askedGithub = new Promise<void>((done) => (asked = done))
    world.onCreate = asked
    const first = askForChanges(deps, ALICE, taskId, 'one')
    // The second asks while GitHub is opening the first one's issue.
    await askedGithub
    const second = askForChanges(deps, PM, taskId, 'two')
    await new Promise((done) => setTimeout(done, 300))
    open()
    const answers = await Promise.all([first, second])
    expect(answers.map((a) => [a.followUp.number, a.existing])).toEqual([
      [101, false],
      [101, true],
    ])
    expect(world.issues).toHaveLength(2)
    // One review, of whoever asked first.
    expect(await getDb().select().from(requestReview)).toMatchObject([
      { outcome: 'changes_requested', actor: 'person:1' },
    ])
  })

  it('answers with an older follow-up opened again, never a new one', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    await askForChanges(deps, ALICE, taskId, 'one')
    world.states[101] = 'closed'
    expect(await askForChanges(deps, ALICE, taskId, 'two')).toMatchObject({
      followUp: { number: 102 },
    })
    world.states[102] = 'closed'
    world.states[101] = 'open'
    expect(await askForChanges(deps, ALICE, taskId, 'three')).toEqual({
      taskId,
      existing: true,
      followUp: {
        repository: 'Paulo/App',
        number: 101,
        url: 'https://github.com/Paulo/App/issues/101',
      },
    })
    expect(world.issues).toHaveLength(3)
    // The card links both, so the open one is reachable.
    expect((await cardsOf(ALICE)).find((c) => c.taskId === taskId)?.followUps).toEqual([
      { issueNumber: 101, url: 'https://github.com/Paulo/App/issues/101' },
      { issueNumber: 102, url: 'https://github.com/Paulo/App/issues/102' },
    ])
  })

  it('answers with an open follow-up while a newer claim waits for its issue, and never takes that claim', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    await askForChanges(deps, ALICE, taskId, 'one')
    world.states[101] = 'closed'
    // The next ask never reaches GitHub: its claim stays, with no issue.
    world.create = 'drop'
    await expect(askForChanges(deps, ALICE, taskId, 'two')).rejects.toThrow('fetch failed')
    world.create = 'ok'
    world.states[101] = 'open'
    later(world)
    expect(await askForChanges(deps, ALICE, taskId, 'three')).toMatchObject({
      existing: true,
      followUp: { number: 101 },
    })
    expect(world.issues).toHaveLength(2)
  })

  it('files one issue when two asks take an expired claim at once', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    world.create = 'drop'
    await expect(askForChanges(deps, ALICE, taskId, 'one')).rejects.toThrow('fetch failed')
    world.create = 'ok'
    later(world)
    let open!: () => void
    world.createGate = new Promise((done) => (open = done))
    const both = [
      askForChanges(deps, ALICE, taskId, 'two'),
      askForChanges(deps, PM, taskId, 'three'),
    ]
    await new Promise((done) => setTimeout(done, 300))
    open()
    const answers = await Promise.all(both)
    expect(answers.map((a) => a.followUp.number)).toEqual([101, 101])
    expect(answers.map((a) => a.existing).sort()).toEqual([false, true])
    expect(world.issues).toHaveLength(2)
    // One review, of the ask whose words GitHub opened.
    const winner = answers[0].existing ? 'person:7' : 'person:1'
    expect(world.issues[1].body).toContain(winner === 'person:1' ? 'two' : 'three')
    expect(await getDb().select().from(requestReview)).toMatchObject([{ actor: winner }])
  })

  it('answers with the other’s follow-up, opening none, for an ask whose claim was taken again while it waited for its token', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    let give!: () => void
    world.tokenGate = new Promise((done) => (give = done))
    let asked!: () => void
    const waiting = new Promise<void>((done) => (asked = done))
    world.onToken = asked
    const slow = askForChanges(deps, ALICE, taskId, 'slow')
    await waiting
    // Its claim expired: another ask finds no issue on GitHub, takes it again and opens the follow-up.
    later(world)
    expect(await askForChanges(deps, PM, taskId, 'quick')).toMatchObject({
      existing: false,
      followUp: { number: 101 },
    })
    give()
    // It answers with the follow-up the other opened, as a second ask does.
    expect(await slow).toMatchObject({ existing: true, followUp: { number: 101 } })
    expect(world.issues).toHaveLength(2)
    expect(world.issues[1].body).toContain('quick')
    const [followUp] = await getDb()
      .select()
      .from(businessRequest)
      .where(eq(businessRequest.followUpOf, taskId))
    expect(followUp.issueNumber).toBe(101)
    expect(await getDb().select().from(requestReview)).toMatchObject([{ actor: 'person:7' }])
  })

  it('asks GitHub for no second follow-up while the first call is still waiting for its answer past the wait', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    let open!: () => void
    world.createGate = new Promise((done) => (open = done))
    let asked!: () => void
    const askedGithub = new Promise<void>((done) => (asked = done))
    world.onCreate = asked
    const slow = askForChanges(deps, ALICE, taskId, 'slow')
    await askedGithub
    world.onCreate = undefined
    world.createGate = undefined
    // The claim is past its wait and GitHub lists nothing yet, but the first call has not ended: the second waits.
    later(world)
    const quick = askForChanges(deps, PM, taskId, 'quick')
    await new Promise((done) => setTimeout(done, 600))
    expect(world.issues).toHaveLength(1)
    open()
    const answers = await Promise.all([slow, quick])
    expect(answers.map((a) => [a.followUp.number, a.existing])).toEqual([
      [101, false],
      [101, true],
    ])
    // Exactly one follow-up on GitHub, with the words of the call that opened it, and its review.
    expect(world.issues).toHaveLength(2)
    expect(world.issues[1].body).toContain('slow')
    const [followUp] = await getDb()
      .select()
      .from(businessRequest)
      .where(eq(businessRequest.followUpOf, taskId))
    expect(followUp).toMatchObject({ issueNumber: 101 })
    expect(await getDb().select().from(requestReview)).toMatchObject([{ actor: 'person:1' }])
  })

  it('neither takes again nor gives back a request whose call to GitHub has not ended, past the wait', async () => {
    const { world, deps } = github()
    const one = request()
    let open!: () => void
    world.createGate = new Promise((done) => (open = done))
    let asked!: () => void
    const askedGithub = new Promise<void>((done) => (asked = done))
    world.onCreate = asked
    const first = createRequest(deps, ALICE, one)
    await askedGithub
    world.onCreate = undefined
    world.createGate = undefined
    later(world)
    await expect(createRequest(deps, ALICE, one)).rejects.toThrow('already being opened')
    await expect(settleRequest(deps, ALICE, one.submissionId)).rejects.toThrow('still being opened')
    open()
    expect(await first).toMatchObject({ number: 100 })
    expect(world.issues).toHaveLength(1)
    expect(await settleRequest(deps, ALICE, one.submissionId)).toMatchObject({
      created: { number: 100 },
    })
  })

  it('opens one follow-up when the first call gets its token while a retry is deciding on an expired claim', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    let give!: () => void
    world.tokenGate = new Promise((done) => (give = done))
    let atToken!: () => void
    const waiting = new Promise<void>((done) => (atToken = done))
    world.onToken = atToken
    const slow = askForChanges(deps, ALICE, taskId, 'slow')
    await waiting
    later(world)
    // The retry lists GitHub before the first call could open anything, and is still deciding on it.
    let release!: () => void
    world.listGate = new Promise((done) => (release = done))
    let listing!: () => void
    const listed = new Promise<void>((done) => (listing = done))
    world.onList = listing
    const retry = askForChanges(deps, PM, taskId, 'retry')
    await listed
    // The first call gets its token now; were it to ask GitHub, it would lose the answer.
    world.create = 'lose_answer'
    give()
    await new Promise((done) => setTimeout(done, 300))
    expect(world.issues).toHaveLength(1)
    world.create = 'ok'
    release()
    const answers = await Promise.all([slow, retry])
    expect(answers.map((a) => [a.followUp.number, a.existing])).toEqual([
      [101, true],
      [101, false],
    ])
    expect(world.issues).toHaveLength(2)
    expect(world.issues[1].body).toContain('retry')
    expect(await getDb().select().from(requestReview)).toMatchObject([{ actor: 'person:7' }])
  })

  it('looks at GitHub again when the first call asked it and lost the answer after a retry already looked', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    let give!: () => void
    world.tokenGate = new Promise((done) => (give = done))
    let atToken!: () => void
    const waiting = new Promise<void>((done) => (atToken = done))
    world.onToken = atToken
    const slow = askForChanges(deps, ALICE, taskId, 'slow')
    await waiting
    // A retry looks while the claim is young and the first call has asked GitHub nothing yet: it finds nothing.
    let release!: () => void
    world.listGate = new Promise((done) => (release = done))
    let listing!: () => void
    const listed = new Promise<void>((done) => (listing = done))
    world.onList = listing
    const retry = askForChanges(deps, PM, taskId, 'retry')
    await listed
    release()
    await new Promise((done) => setTimeout(done, 100))
    // Then the first call opens the follow-up and loses GitHub's answer, between two passes of the retry.
    world.create = 'lose_answer'
    give()
    await expect(slow).rejects.toThrow('socket hang up')
    world.create = 'ok'
    const started = Date.now()
    expect(await retry).toMatchObject({ existing: true, followUp: { number: 101 } })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(world.issues).toHaveLength(2)
  })

  it('waits for the follow-up of another retry that took the expired claim first, within its wait', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    world.create = 'drop'
    await expect(askForChanges(deps, ALICE, taskId, 'one')).rejects.toThrow('fetch failed')
    world.create = 'ok'
    later(world)
    let release!: () => void
    world.listGate = new Promise((done) => (release = done))
    let listing!: () => void
    const listed = new Promise<void>((done) => (listing = done))
    world.onList = listing
    const first = askForChanges(deps, ALICE, taskId, 'first')
    await listed
    // The second finds the first deciding, then opening the follow-up: it waits, it never gives up early.
    const second = askForChanges(deps, PM, taskId, 'second')
    let open!: () => void
    world.createGate = new Promise((done) => (open = done))
    let asked!: () => void
    const askedGithub = new Promise<void>((done) => (asked = done))
    world.onCreate = asked
    release()
    await askedGithub
    await new Promise((done) => setTimeout(done, 600))
    open()
    const answers = await Promise.all([first, second])
    expect(answers.map((a) => [a.followUp.number, a.existing])).toEqual([
      [101, false],
      [101, true],
    ])
    expect(world.issues).toHaveLength(2)
  })

  it('records the ask that took an expired claim again, with its time, since its note is what GitHub shows', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    world.create = 'drop'
    await expect(askForChanges(deps, PM, taskId, 'one')).rejects.toThrow('fetch failed')
    const [first] = await getDb().select().from(requestReview)
    expect(first).toMatchObject({ actor: 'person:7' })
    world.create = 'ok'
    later(world)
    expect(await askForChanges(deps, ALICE, taskId, 'two')).toMatchObject({
      existing: false,
      followUp: { number: 101 },
    })
    expect(world.issues[1].body).toContain('two')
    const reviews = await getDb().select().from(requestReview)
    expect(reviews).toHaveLength(1)
    expect(reviews[0]).toMatchObject({
      id: first.id,
      actor: 'person:1',
      versions: ['v1.2.0'],
      followUpRequestId: first.followUpRequestId,
    })
    expect(reviews[0].at).toEqual(world.now)
  })

  it('never takes as its follow-up an issue that only quotes its mark, which another request records', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    // A request whose description quotes the mark the first follow-up will have.
    await createRequest(deps, ALICE, {
      ...request(),
      description: `Like this:\n${requestMarker(followUpSubmission(taskId, 0))}`,
    })
    world.create = 'drop'
    await expect(askForChanges(deps, ALICE, taskId, 'one')).rejects.toThrow('fetch failed')
    world.create = 'ok'
    later(world)
    expect(await askForChanges(deps, ALICE, taskId, 'two')).toMatchObject({
      existing: false,
      followUp: { number: 102 },
    })
    const recorded = await getDb().select().from(businessRequest)
    expect(recorded.map((r) => r.issueNumber).sort()).toEqual([100, 101, 102])
  })

  it('refuses to choose between two issues of the App that both end with its mark', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    world.create = 'drop'
    await expect(askForChanges(deps, ALICE, taskId, 'one')).rejects.toThrow('fetch failed')
    const mark = requestMarker(followUpSubmission(taskId, 0))
    for (const number of [150, 151])
      world.issues.push({
        repo: 'Paulo/App',
        number,
        title: 'Changes',
        body: `note\n\n---\n${mark}\n`,
        labels: [],
        authorId: APP,
        createdAt: new Date(),
      })
    world.create = 'ok'
    later(world)
    await expect(askForChanges(deps, ALICE, taskId, 'two')).rejects.toThrow(
      '#150 and #151 with the mark',
    )
    expect(world.issues).toHaveLength(3)
    const [followUp] = await getDb()
      .select()
      .from(businessRequest)
      .where(eq(businessRequest.followUpOf, taskId))
    expect(followUp.issueNumber).toBeNull()
  })

  it('offers Ask for changes only on a live GitHub issue of an enabled repository', async () => {
    const { deps } = github()
    const taskId = await aliceLive(deps)
    const card = async () => (await cardsOf(OWNER)).find((c) => c.taskId === taskId)
    expect(await card()).toMatchObject({ column: 'live', mayAskForChanges: true })
    await getDb().update(task).set({ source: 'linear' }).where(eq(task.id, taskId))
    expect(await card()).toMatchObject({ mayAskForChanges: false })
    await getDb().update(task).set({ source: 'github' }).where(eq(task.id, taskId))
    await getDb().update(repository).set({ enabled: false })
    expect(await card()).toMatchObject({ mayAskForChanges: false })
  })

  it('keeps who asked, when, through a lost answer found again by a retry, before or after the claim’s wait', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    const before = new Date()
    world.create = 'lose_answer'
    await expect(askForChanges(deps, PM, taskId, 'one')).rejects.toThrow('socket hang up')
    // Recorded with the claim: the PM's action, at its time, before GitHub's answer.
    const [recorded] = await getDb().select().from(requestReview)
    expect(recorded).toMatchObject({
      actor: 'person:7',
      outcome: 'changes_requested',
      versions: ['v1.2.0'],
    })
    expect(recorded.at.getTime()).toBeGreaterThanOrEqual(before.getTime())
    world.create = 'ok'
    // The retry finds the issue GitHub opened: not a new one, and the review stays the PM's.
    expect(await askForChanges(deps, ALICE, taskId, 'again')).toMatchObject({
      existing: true,
      followUp: { number: 101 },
    })
    expect(world.issues).toHaveLength(2)
    expect(await getDb().select().from(requestReview)).toEqual([recorded])

    // The same once the claim waited past its time: asking again on the original card finds the lost one.
    world.states[101] = 'closed'
    world.create = 'lose_answer'
    await expect(askForChanges(deps, PM, taskId, 'two')).rejects.toThrow('socket hang up')
    const claim = (await cardsOf(ALICE)).find((c) => c.issueNumber === null)
    // The card offers no "check again" the claims route would refuse: asking again settles it.
    expect(claim).toMatchObject({ mine: true, claim: null })
    world.create = 'ok'
    later(world)
    const pending = await getDb()
      .select()
      .from(businessRequest)
      .where(isNull(businessRequest.issueNumber))
    expect(pending).toHaveLength(1)
    expect(await askForChanges(deps, ALICE, taskId, 'three')).toMatchObject({
      existing: true,
      followUp: { number: 102 },
    })
    expect(world.issues).toHaveLength(3)
    expect(
      (await getDb().select().from(requestReview)).map((r) => [r.actor, r.followUpRequestId]),
    ).toEqual([
      ['person:7', recorded.followUpRequestId],
      ['person:7', pending[0].id],
    ])
  })

  it('leaves no review of a follow-up GitHub refused', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    world.create = 'refuse'
    await expect(askForChanges(deps, ALICE, taskId, 'one')).rejects.toThrow('422')
    expect(await getDb().select().from(requestReview)).toEqual([])
    expect((await cardsOf(ALICE)).find((c) => c.taskId === taskId)).toMatchObject({
      review: 'awaiting',
      followUps: [],
    })
  })

  it('files no follow-up in a repository that is no longer enabled', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    await getDb().update(repository).set({ enabled: false })
    await expect(askForChanges(deps, ALICE, taskId, 'one')).rejects.toThrow('not enabled')
    expect(world.issues).toHaveLength(1)
    expect(
      await getDb().select().from(businessRequest).where(eq(businessRequest.followUpOf, taskId)),
    ).toEqual([])
    expect(await getDb().select().from(requestReview)).toEqual([])
  })

  it('waits for the answer of the call GitHub opened the follow-up for, and records it once, when it arrives late', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    let answer!: () => void
    world.answerGate = new Promise((done) => (answer = done))
    let opened!: () => void
    const madeOnGithub = new Promise<void>((done) => (opened = done))
    world.onOpened = opened
    const first = askForChanges(deps, ALICE, taskId, 'one')
    await madeOnGithub
    // A retry sees the issue on GitHub while the first answer is still on its way: that call records it.
    const retry = askForChanges(deps, PM, taskId, 'two')
    await new Promise((done) => setTimeout(done, 600))
    const [waiting] = await getDb()
      .select()
      .from(businessRequest)
      .where(eq(businessRequest.followUpOf, taskId))
    expect(waiting).toMatchObject({ issueNumber: null, openedAt: null })
    answer()
    const answers = await Promise.all([first, retry])
    expect(answers.map((a) => [a.followUp.number, a.existing])).toEqual([
      [101, false],
      [101, true],
    ])
    expect(world.issues).toHaveLength(2)
    const [after] = await getDb()
      .select()
      .from(businessRequest)
      .where(eq(businessRequest.followUpOf, taskId))
    expect(after.issueNumber).toBe(101)
    expect(after.openedAt).not.toBeNull()
    expect(await getDb().select().from(requestReview)).toMatchObject([{ actor: 'person:1' }])
  })

  it('files the next follow-up when the one GitHub opened for a lost answer closed since', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    world.create = 'lose_answer'
    await expect(askForChanges(deps, ALICE, taskId, 'one')).rejects.toThrow('socket hang up')
    world.create = 'ok'
    world.states[101] = 'closed'
    expect(await askForChanges(deps, ALICE, taskId, 'two')).toMatchObject({
      existing: false,
      followUp: { number: 102 },
    })
    expect(world.issues).toHaveLength(3)
    expect(world.issues[2].body).toContain('two')
    // GitHub does not say: nothing is reported open, nothing is filed.
    world.create = 'lose_answer'
    world.states[102] = 'closed'
    await expect(askForChanges(deps, ALICE, taskId, 'three')).rejects.toThrow('socket hang up')
    world.create = 'ok'
    world.states[103] = undefined
    await expect(askForChanges(deps, ALICE, taskId, 'four')).rejects.toThrow('did not say')
    expect(world.issues).toHaveLength(4)
  })

  it('cannot be squatted by a request sent with the submission of a follow-up', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    await expect(
      createRequest(deps, ALICE, { ...request(), submissionId: followUpSubmission(taskId, 0) }),
    ).rejects.toThrow('UUID')
    expect(world.issues).toHaveLength(1)
    expect(await askForChanges(deps, ALICE, taskId, 'one')).toMatchObject({
      existing: false,
      followUp: { number: 101 },
    })
  })

  it('posts the original title as inert text', async () => {
    const { world, deps } = github()
    const taskId = await aliceLive(deps)
    await getDb()
      .update(task)
      .set({ issueTitle: 'Ping @team, see https://evil.example' })
      .where(eq(task.id, taskId))
    await askForChanges(deps, ALICE, taskId, 'one')
    expect(world.issues[1].title).toContain('Changes to #100')
    expect(world.issues[1].title).not.toContain('@team')
    expect(world.issues[1].title).not.toContain('https://')
  })
})
