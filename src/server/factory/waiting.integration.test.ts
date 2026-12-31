import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, question, task } from '../db/schema'

import { FakeGithub } from '../../test/fake-github'
import { answerMarker, pollAnswers, freeSnapshot } from './waiting'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query('truncate table question, task, ingress restart identity cascade')
})
afterAll(() => getStorageManager().dispose())

const TTL = 86_400_000
const ASKED = new Date('2026-11-01T00:00:00Z')

/** A cancelled task's question that holds `snapshotId`. */
async function seed(snapshotId: string) {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: 'd-1',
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
      issueNumber: 1,
      issueTitle: 'Issue 1',
      stage: 'cancelled',
    })
    .returning({ id: task.id })
  const [q] = await db
    .insert(question)
    .values({
      taskId: t.id,
      body: 'Which?',
      commentId: 'c1',
      askedAt: ASKED,
      snapshotId,
      costUsd: 0,
    })
    .returning()
  return q
}

const snapshotOf = async (id: number) =>
  (await getDb().select().from(question).where(eq(question.id, id)))[0]?.snapshotId

describe('freeSnapshot', () => {
  it('clears the snapshot it deleted', async () => {
    const q = await seed('snap-old')
    await freeSnapshot({ db: getDb(), deleteSnapshot: async () => {}, ttlMs: TTL }, q, new Date())
    expect(await snapshotOf(q.id)).toBeNull()
  })

  it('leaves a snapshot stored since the question was read', async () => {
    const q = await seed('snap-old')
    await getDb().update(question).set({ snapshotId: 'snap-new' }).where(eq(question.id, q.id))
    await freeSnapshot({ db: getDb(), deleteSnapshot: async () => {}, ttlMs: TTL }, q, new Date())
    expect(await snapshotOf(q.id)).toBe('snap-new')
  })
})

it('does not poll disabled answers but still expires unanswered questions', async () => {
  const q = await seed('snap')
  await getPool().query('truncate repository cascade')
  await getPool().query("insert into repository(full_name) values ('paulo/app')")
  await getPool().query(
    "insert into configuration_revision(repository_id,section,state,value) select id,'triggers','active',$1 from repository",
    [{ answer: { enabled: false } }],
  )
  await getDb().update(task).set({ stage: 'waiting' }).where(eq(task.id, q.taskId))
  const api = new FakeGithub()
  const deps = {
    db: getDb(),
    api,
    github: api.appClient(),
    inTransaction: async (): Promise<never> => {
      throw Error('unexpected resume')
    },
    ttlMs: TTL,
  }
  expect(await pollAnswers({ ...deps, now: () => ASKED })).toEqual({
    answered: [],
    expired: [],
    waiting: 1,
  })
  expect(
    (await pollAnswers({ ...deps, now: () => new Date(ASKED.getTime() + TTL + 1) })).expired,
  ).toEqual([q.id])
})

it('with answers off takes only the recorded coordinator comment with the marker for this question', async () => {
  const q = await seed('snap')
  const db = getDb()
  await getPool().query('truncate repository cascade')
  await getPool().query("insert into repository(full_name) values ('paulo/app')")
  await getPool().query(
    "insert into configuration_revision(repository_id,section,state,value) select id,'triggers','active',$1 from repository",
    [{ answer: { enabled: false } }],
  )
  await db.update(task).set({ stage: 'waiting' }).where(eq(task.id, q.taskId))
  await getPool().query(
    "insert into coordinator_action(task_id,exception_kind,head_sha,action,reason,draft,outcome) values($1,'waiting','x','answer','answer',$2,'applied')",
    [q.taskId, { questionId: q.id, answerCommentId: '42' }],
  )
  const api = new FakeGithub()
  const comment = {
    author: 'factory',
    authorType: 'Bot',
    association: 'NONE',
    createdAt: new Date(+ASKED + 1),
  }
  const body = answerMarker(q.id) + ' use blue'
  // The pass reads the repository's comments in one listing (#1926); the seeded task's issue is #1.
  api.listRepositoryIssueComments = async () => ({
    complete: true,
    comments: [
      { ...comment, id: '42', body },
      { ...comment, id: '43', body: answerMarker(q.id) + ' unrelated' },
      { ...comment, id: '44', authorType: 'User', association: 'OWNER', body: 'ordinary' },
    ].map((c) => ({ ...c, issueNumber: 1 })),
  })
  const queued: number[] = []
  const result = await pollAnswers({
    db,
    github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
    api,
    ttlMs: TTL,
    now: () => new Date(+ASKED + 10),
    inTransaction: (work) =>
      work(
        db,
        async (_, id) => {
          queued.push(id)
        },
        async () => {},
      ),
  })
  expect(result.answered).toEqual([q.id])
  expect(queued).toEqual([q.id])
  expect((await db.select().from(question))[0].answer).toBe(body)
})
