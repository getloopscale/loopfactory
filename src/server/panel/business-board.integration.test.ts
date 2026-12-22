import { eq } from 'drizzle-orm'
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
  stageEvent,
  task,
} from '../db/schema'
import { answerMarker, pollAnswers } from '../factory/waiting'
import type { IssueComment } from '../github/pulls'

import {
  answerRequest,
  businessBoard,
  businessRound,
  createRequest,
  setPriority,
  type BusinessDeps,
} from './business-board'

const OWNER = { id: 'owner', role: 'owner', actor: 'owner:token' }
const PM = { id: 'person:7', role: 'pm', person: 7, actor: 'person:7' }
const ALICE = { id: 'person:1', role: 'requester', person: 1, actor: 'person:1' }
const BOB = { id: 'person:2', role: 'requester', person: 2, actor: 'person:2' }

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table request_answer, business_request, question, release_check_journey, release_check_round, stage_event, task, ingress, repository restart identity cascade',
  )
  await getDb().insert(repository).values({ fullName: 'paulo/app', enabled: true })
  await getDb().insert(repository).values({ fullName: 'paulo/off', enabled: false })
})
afterAll(() => getStorageManager().dispose())

/** A GitHub that opens issues from 100 on and keeps the comments and labels it was given. */
function github(db: Database = getDb()) {
  const world = {
    issues: [] as { repo: string; title: string; labels: string[] }[],
    comments: [] as IssueComment[],
    added: [] as string[],
    removed: [] as string[],
  }
  const deps: BusinessDeps = {
    db,
    github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) as never },
    issues: {
      async createIssue(repo, _t, issue) {
        world.issues.push({ repo, title: issue.title, labels: issue.labels ?? [] })
        const number = 99 + world.issues.length
        return { number, url: `https://github.com/${repo}/issues/${number}` }
      },
      async ensureLabel() {},
      async addLabels(_r, _t, _n, labels) {
        world.added.push(...labels)
      },
      async removeLabel(_r, _t, _n, label) {
        world.removed.push(label)
      },
    },
    api: {
      async commentOnIssue(_r, _t, _n, body) {
        const id = String(500 + world.comments.length)
        world.comments.push({
          id,
          body,
          author: 'factory[bot]',
          authorType: 'Bot',
          association: 'NONE',
          createdAt: new Date(Date.now() + 1000),
        })
        return id
      },
    },
  }
  return { world, deps }
}

/** The task the `issues` delivery makes for an issue, with its stages in order. */
async function aTask(issueNumber: number, stages: string[], labels: string[] = []) {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `d-${issueNumber}-${Math.random()}`,
      event: 'issues',
      repository: 'paulo/app',
      payload: { issue: { labels: labels.map((name) => ({ name })) } },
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
      issueNumber,
      issueTitle: `Issue ${issueNumber}`,
      stage: stages.at(-1) as never,
    })
    .returning({ id: task.id })
  for (const stage of stages)
    await db.insert(stageEvent).values({ taskId: t.id, stage: stage as never })
  return t.id
}

const request = {
  repository: 'paulo/app',
  kind: 'bug' as const,
  title: 'The export button does nothing',
  description: 'Clicking Export on the report page does nothing.',
}

describe('creating a request', () => {
  it('opens a factory issue as the App and records who asked, whichever arrives first', async () => {
    const { world, deps } = github()
    // The delivery of the issue comes first: the task exists before the request is recorded.
    await aTask(100, ['intake'])
    const created = await createRequest(deps, ALICE, request)
    expect(created).toMatchObject({ repository: 'paulo/app', number: 100 })
    expect(world.issues[0].labels).toEqual(['factory', 'bug'])
    // The second request has no task yet: it is queued, with no place.
    await createRequest(deps, ALICE, { ...request, title: 'Second' })
    const board = await businessBoard(getDb(), ALICE)
    expect(board.cards.map((c) => [c.issueNumber, c.column, c.taskId !== null])).toEqual([
      [100, 'queued', true],
      [101, 'queued', false],
    ])
    expect(board.cards.every((c) => c.mine && c.mayTakeMoreRounds)).toBe(true)
    // Once its delivery arrives, the same request is the task's.
    await aTask(101, ['intake'])
    expect((await businessBoard(getDb(), ALICE)).cards.every((c) => c.taskId !== null)).toBe(true)
  })

  it('refuses a repository that is not enabled', async () => {
    const { world, deps } = github()
    await expect(
      createRequest(deps, ALICE, { ...request, repository: 'paulo/off' }),
    ).rejects.toThrow('not enabled')
    expect(world.issues).toEqual([])
  })
})

describe('who sees what', () => {
  it('shows a requester only their own requests, and a PM and the owner every task', async () => {
    const { deps } = github()
    await createRequest(deps, ALICE, request)
    await createRequest(deps, BOB, { ...request, title: 'Bob' })
    await aTask(100, ['intake'])
    await aTask(101, ['intake'])
    await aTask(7, ['intake', 'build'])
    expect((await businessBoard(getDb(), ALICE)).cards.map((c) => c.issueNumber)).toEqual([100])
    expect((await businessBoard(getDb(), BOB)).cards.map((c) => c.issueNumber)).toEqual([101])
    expect((await businessBoard(getDb(), PM)).cards).toHaveLength(3)
    expect((await businessBoard(getDb(), OWNER)).cards).toHaveLength(3)
  })

  it('lets only a PM change a priority, and only with priority labels', async () => {
    const { world, deps } = github()
    const id = await aTask(7, ['intake'])
    await expect(setPriority(deps, ALICE, id, 1)).rejects.toThrow('only a PM')
    await expect(setPriority(deps, PM, id, 9)).rejects.toThrow('a priority is one of')
    await setPriority(deps, PM, id, 2)
    expect(world.added).toEqual(['priority:2'])
    expect(world.removed).toEqual(['priority:1', 'priority:3', 'priority:4', 'priority:5'])
  })
})

describe('answering from the board', () => {
  it('posts the answer on the issue and lets poll-answers take it like one written on GitHub', async () => {
    const { world, deps } = github()
    await createRequest(deps, ALICE, request)
    const id = await aTask(100, ['intake', 'waiting'])
    const [q] = await getDb()
      .insert(question)
      .values({
        taskId: id,
        origin: 'readiness',
        body: 'Which report?',
        commentId: '1',
        costUsd: 0,
        askedAt: new Date(Date.now() - 60_000),
      })
      .returning()
    const card = (await businessBoard(getDb(), ALICE)).cards[0]
    expect(card).toMatchObject({ column: 'needs_answer', question: { id: q.id, answered: false } })

    await expect(answerRequest(deps, BOB, id, q.id, 'the monthly one')).rejects.toThrow(
      'no such request',
    )
    await answerRequest(deps, ALICE, id, q.id, 'the monthly one')
    expect(world.comments[0].body).toContain(answerMarker(q.id))
    await expect(answerRequest(deps, ALICE, id, q.id, 'again')).rejects.toThrow('already answered')

    // A bot comment nobody recorded, with the same marker, is not an answer.
    const forged: IssueComment = { ...world.comments[0], id: '999' }
    const queued: number[] = []
    const result = await pollAnswers({
      db: getDb(),
      github: deps.github as never,
      api: { listIssueComments: async () => [forged, ...world.comments] } as never,
      inTransaction: (work) =>
        work(
          getDb(),
          async () => {},
          async (taskId) => {
            queued.push(taskId)
            await getDb().update(task).set({ stage: 'intake' }).where(eq(task.id, taskId))
          },
        ),
      ttlMs: 7 * 86_400_000,
    })
    expect(result.answered).toEqual([q.id])
    const [stored] = await getDb().select().from(question).where(eq(question.id, q.id))
    expect(stored.answer).toContain('the monthly one')
    expect(stored.answer).not.toContain('999')
    expect(queued).toEqual([id])
    expect((await businessBoard(getDb(), ALICE)).cards[0].column).toBe('queued')
  })
})

describe('a request that is live', () => {
  it('gives a PM the journeys of a passed round, without its evidence', async () => {
    const [round] = await getDb()
      .insert(releaseCheckRound)
      .values({ repository: 'paulo/app', tag: 'v1.2.0', sha: 'abc', mode: 'auto', state: 'passed' })
      .returning()
    await getDb()
      .insert(releaseCheckJourney)
      .values({ roundId: round.id, journey: 'sign-in', state: 'passed', oracle: 'sees the board' })
    const view = await businessRound(getDb(), round.id)
    expect(view).toMatchObject({ tag: 'v1.2.0', journeys: [{ state: 'passed' }] })
    expect(JSON.stringify(view)).not.toContain('evidence')
    expect(await getDb().select().from(businessRequest)).toEqual([])
  })
})
