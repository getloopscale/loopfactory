import { createHmac } from 'node:crypto'

import { and, count, desc, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { PostgresJobBackend, createOutbox, createQueueClient } from 'loopzero/server/jobs'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createPool, getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { decision, finding, ingress, stageEvent, task } from '../db/schema'
import { FakeGithub, githubAnswered } from '../../test/fake-github'
import { fetchIssue } from '../github/issues'
import { createRateGate } from '../github/rate-limit'

import { currentIssueOf, type CurrentIssue } from './current-issue'
import { replayDeferred } from './deferred'
import { recordAndQueue } from './queue'
import { DEFERRED_READ, type Delivery } from './record'
import { handleGithubDelivery } from './webhook'

/** The GitHub a send-back turns auto-merge off on (#1073), faked: `recordAndQueue` builds its own client. */
const github = vi.hoisted(() => ({ api: undefined as unknown }))
vi.mock('../github/pulls', async (original) => ({
  ...(await original<typeof import('../github/pulls')>()),
  createGithubApi: () => github.api,
}))
vi.mock('../factory/deps', async (original) => ({
  ...(await original<typeof import('../factory/deps')>()),
  githubAppFromEnv: () => ({ installationToken: async () => ({ token: 't' }) }),
}))

const backend = PostgresJobBackend.fromStorageManager(getStorageManager(), 'main', createPool)
const queue = createQueueClient(backend, createOutbox())

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await backend.migrate()
})
beforeEach(async () => {
  await getPool().query(
    'truncate table stage_event, task, ingress, external_review, loopzero_jobs, repository restart identity cascade',
  )
  await getPool().query("insert into repository (full_name, enabled) values ('paulo/app', true)")
})
afterAll(() => getStorageManager().dispose())

const labeled = (number = 7, label = 'factory'): unknown => ({
  action: 'labeled',
  label: { name: label },
  issue: { number, title: 'Fix it', labels: [{ name: label }] },
  repository: { full_name: 'paulo/app' },
})
const delivery = (id: string, payload: unknown = labeled(), event = 'issues'): Delivery => ({
  deliveryId: id,
  event,
  payload,
})

/** What the issue looks like on GitHub now, when a test says so; otherwise what the delivery says of it. */
let issueNow: CurrentIssue | Error | undefined
const reads: string[] = []
beforeEach(() => {
  issueNow = undefined
  reads.length = 0
})

/** The issue as the delivery describes it: GitHub agrees with it unless a test pinned `issueNow`. */
function asDelivered(payload: unknown): CurrentIssue {
  const p = payload as { action?: string; issue?: { labels?: { name: string }[] } }
  const labels = (p.issue?.labels ?? []).map((l) => l.name)
  if (p.action === 'closed') return { state: 'closed', labels }
  if (p.action === 'unlabeled')
    return { state: 'open', labels: labels.filter((l) => l !== 'factory') }
  return { state: 'open', labels }
}

const record = (d: Delivery, q = queue) =>
  recordAndQueue(d, q, undefined, async (repo, number) => {
    reads.push(`${repo}#${number}`)
    if (issueNow instanceof Error) throw issueNow
    return issueNow ?? asDelivered(d.payload)
  })

const jobs = async () =>
  (await getPool().query<{ name: string; input: unknown }>('select name, input from loopzero_jobs'))
    .rows

describe('a delivery and its job', () => {
  it('queues exactly one immediately leasable run-task job for the task it created', async () => {
    const result = await record(delivery('d-1'), queue)

    expect(result.status).toBe('task_created')
    const [{ id }] = await getDb().select().from(task)
    expect(await jobs()).toEqual([{ name: 'run-task', input: { taskId: id } }])
    expect(await backend.dequeue({})).toMatchObject([
      { name: 'run-task', input: { taskId: id }, attempts: 1 },
    ])
  })

  it('queues nothing for a redelivery', async () => {
    await record(delivery('d-1'), queue)
    const again = await record(delivery('d-1'), queue)

    expect(again).toEqual({ status: 'duplicate' })
    expect(await jobs()).toHaveLength(1)
  })

  it('queues nothing when the issue already has a task', async () => {
    await record(delivery('d-1'), queue)
    const again = await record(delivery('d-2'), queue)

    expect(again.status).toBe('task_exists')
    expect(await jobs()).toHaveLength(1)
  })

  it('queues nothing for a delivery that is ignored', async () => {
    const result = await record(delivery('d-1', labeled(7, 'bug')), queue)

    expect(result.status).toBe('ignored')
    expect(await jobs()).toHaveLength(0)
  })

  it('queues nothing for a delivery that is routed', async () => {
    const closed = { ...(labeled() as object), action: 'closed', sender: { login: 'alice' } }
    const result = await record(delivery('d-1', closed), queue)

    expect(result.status).toBe('routed')
    expect(await jobs()).toHaveLength(0)
  })

  it('rolls the delivery and the task back when the job cannot be queued', async () => {
    const broken = {
      ...queue,
      enqueueInTransaction: async () => {
        throw new Error('queue is down')
      },
    } as unknown as typeof queue

    await expect(record(delivery('d-1'), broken)).rejects.toThrow('queue is down')

    const db = getDb()
    expect((await db.select({ n: count() }).from(ingress))[0].n).toBe(0)
    expect((await db.select({ n: count() }).from(task))[0].n).toBe(0)
    expect(await jobs()).toHaveLength(0)
  })

  it('lets the same delivery succeed once the queue is back', async () => {
    const broken = {
      ...queue,
      enqueueInTransaction: async () => {
        throw new Error('queue is down')
      },
    } as unknown as typeof queue
    await record(delivery('d-1'), broken).catch(() => {})

    const result = await record(delivery('d-1'), queue)

    expect(result.status).toBe('task_created')
    expect(await jobs()).toHaveLength(1)
  })
})

describe('an issue that no longer asks for the work', () => {
  const changed = (action: string, extra: object = {}): unknown => ({
    ...(labeled() as object),
    action,
    sender: { login: 'alice' },
    ...extra,
  })
  const closed = () => changed('closed')
  const unlabeled = () => changed('unlabeled', { label: { name: 'factory' } })

  /** A task for issue 7 in `stage`, with a `run-task` job queued for it that no worker took. */
  async function taskIn(stage: string): Promise<number> {
    await record(delivery('take'), queue)
    const [{ id }] = await getDb().select().from(task)
    await getPool().query('update task set stage = $1 where id = $2', [stage, id])
    return id
  }

  const stageOf = async (id: number) =>
    (await getDb().select().from(task).where(eq(task.id, id)))[0].stage
  const lastEvent = async (id: number) =>
    (
      await getDb()
        .select()
        .from(stageEvent)
        .where(eq(stageEvent.taskId, id))
        .orderBy(desc(stageEvent.id))
        .limit(1)
    )[0]

  it('cancels a queued task when its issue is closed, and deletes its queued run', async () => {
    const id = await taskIn('intake')

    const result = await record(delivery('close', closed()), queue)

    expect(result).toMatchObject({ status: 'routed', code: 'issue_closed' })
    expect(await stageOf(id)).toBe('cancelled')
    expect(await lastEvent(id)).toMatchObject({
      stage: 'cancelled',
      detail: { reason: 'the issue was closed', by: 'alice' },
    })
    expect(await jobs()).toEqual([])
  })

  it('cancels a failed task, so it does not run again on its own', async () => {
    const id = await taskIn('failed')

    await record(delivery('close', closed()), queue)

    expect(await stageOf(id)).toBe('cancelled')
    expect(await jobs()).toEqual([])
  })

  it('records the configured label on withdrawal and ignores a disabled close', async () => {
    await getPool().query(
      "insert into configuration_revision(repository_id,section,state,value) select id,'triggers','active',$1 from repository",
      [{ issue_labeled: { enabled: true, label: 'ready' }, issue_closed: { enabled: false } }],
    )
    await record(delivery('take', labeled(7, 'ready')))
    const [{ id }] = await getDb().select().from(task)
    expect(await record(delivery('close', closed()))).toMatchObject({ status: 'ignored' })
    expect(await stageOf(id)).toBe('intake')
    issueNow = { state: 'open', labels: [] }
    await record(delivery('remove', changed('unlabeled', { label: { name: 'ready' } })))
    expect(await lastEvent(id)).toMatchObject({
      stage: 'cancelled',
      detail: { reason: 'the "ready" label was removed' },
    })
  })

  it('cancels a queued task when the factory label is removed', async () => {
    const id = await taskIn('intake')

    const result = await record(delivery('unlabel', unlabeled()), queue)

    expect(result).toMatchObject({ status: 'routed', code: 'issue_unlabeled' })
    expect(await stageOf(id)).toBe('cancelled')
    expect(await lastEvent(id)).toMatchObject({
      stage: 'cancelled',
      detail: { reason: 'the factory label was removed', by: 'alice' },
    })
    expect(await jobs()).toEqual([])
  })

  it('deletes the merge-task job of approved work waiting in merge', async () => {
    const id = await taskIn('merge')
    await getPool().query(`delete from loopzero_jobs`)
    await queue.enqueue('merge-task', { taskId: id, sha: 'abc1234' })

    await record(delivery('close', closed()), queue)

    expect(await stageOf(id)).toBe('cancelled')
    expect(await jobs()).toEqual([])
  })

  it('deletes the resume-task job of a waiting task whose answer was taken', async () => {
    const id = await taskIn('waiting')
    await getPool().query(`delete from loopzero_jobs`)
    await queue.enqueue('resume-task', { taskId: id, questionId: 1 })

    await record(delivery('close', closed()), queue)

    expect(await stageOf(id)).toBe('cancelled')
    expect(await jobs()).toEqual([])
  })

  it('cancels a task whose run a worker holds, and leaves the held job alone', async () => {
    const id = await taskIn('build')
    await getPool().query(`update loopzero_jobs set locked_until = now() + interval '2 minutes'`)

    await record(delivery('close', closed()), queue)

    expect(await stageOf(id)).toBe('cancelled')
    expect(await jobs()).toEqual([{ name: 'run-task', input: { taskId: id } }])
  })

  it('leaves alone a job whose lease ran out, since its run may still be going on', async () => {
    const id = await taskIn('build')
    await getPool().query(
      `update loopzero_jobs set locked_until = now() - interval '1 minute', attempts = 1`,
    )

    await record(delivery('close', closed()), queue)

    expect(await stageOf(id)).toBe('cancelled')
    expect(await jobs()).toEqual([{ name: 'run-task', input: { taskId: id } }])
  })

  it.each(['done', 'handoff'])('leaves a task in %s and its jobs untouched', async (stage) => {
    const id = await taskIn(stage)
    const before = await lastEvent(id)

    await record(delivery('close', closed()), queue)
    await record(delivery('unlabel', unlabeled()), queue)

    expect(await stageOf(id)).toBe(stage)
    expect(await lastEvent(id)).toEqual(before)
    expect(await jobs()).toEqual([{ name: 'run-task', input: { taskId: id } }])
  })

  it('leaves the task of another issue alone', async () => {
    const id = await taskIn('intake')

    await record(
      delivery('close', changed('closed', { issue: { number: 8, title: 'Other', labels: [] } })),
      queue,
    )

    expect(await stageOf(id)).toBe('intake')
    expect(await jobs()).toHaveLength(1)
  })

  it('brings nothing back when the issue is reopened after it was cancelled', async () => {
    const id = await taskIn('intake')
    await record(delivery('close', closed()), queue)

    const result = await record(delivery('reopen', changed('reopened')), queue)

    expect(result).toMatchObject({ status: 'routed', code: 'issue_reopened' })
    expect(await stageOf(id)).toBe('cancelled')
    expect(await jobs()).toEqual([])
  })

  it('cancels nothing twice when the same close is delivered again', async () => {
    const id = await taskIn('intake')
    await record(delivery('close', closed()), queue)
    await record(delivery('close-2', closed()), queue)

    const cancelled = await getDb()
      .select()
      .from(stageEvent)
      .where(and(eq(stageEvent.taskId, id), eq(stageEvent.stage, 'cancelled')))
    expect(cancelled).toHaveLength(1)
  })

  it('starts a cancelled task over when the factory label is added again, and queues its run', async () => {
    const id = await taskIn('intake')
    await record(delivery('unlabel', unlabeled()), queue)

    const result = await record(delivery('relabel', changed('labeled')), queue)

    expect(result).toEqual({ status: 'task_restarted', taskId: id })
    expect(await stageOf(id)).toBe('intake')
    expect(await lastEvent(id)).toMatchObject({
      stage: 'intake',
      detail: { reason: 'the factory label was added again', by: 'alice' },
    })
    expect(await jobs()).toEqual([{ name: 'run-task', input: { taskId: id } }])
  })

  it('starts a failed task over when the factory label is added again, even with its failed job on file', async () => {
    const id = await taskIn('failed')
    await getPool().query(`update loopzero_jobs set failed_at = now(), attempts = 1`)

    const result = await record(delivery('relabel', changed('labeled')), queue)

    expect(result).toEqual({ status: 'task_restarted', taskId: id })
    expect(await stageOf(id)).toBe('intake')
    const pending = await getPool().query('select input from loopzero_jobs where failed_at is null')
    expect(pending.rows).toEqual([{ input: { taskId: id } }])
  })

  it('starts a task over once when the same label delivery arrives twice', async () => {
    await taskIn('intake')
    await record(delivery('unlabel', unlabeled()), queue)
    await record(delivery('relabel', changed('labeled')), queue)

    const again = await record(delivery('relabel', changed('labeled')), queue)

    expect(again).toEqual({ status: 'duplicate' })
    expect(await jobs()).toHaveLength(1)
  })
})

describe('a delivery the issue no longer says (#909)', () => {
  const changed = (action: string, extra: object = {}): unknown => ({
    ...(labeled() as object),
    action,
    sender: { login: 'alice' },
    ...extra,
  })
  const unlabeled = () => changed('unlabeled', { label: { name: 'factory' } })
  const stageOf = async (id: number) =>
    (await getDb().select().from(task).where(eq(task.id, id)))[0].stage
  const lastIngress = async () =>
    (await getDb().select().from(ingress).orderBy(desc(ingress.id)).limit(1))[0]

  async function taskInIntake(): Promise<number> {
    await record(delivery('take'))
    return (await getDb().select().from(task))[0].id
  }

  it('cancels nothing for an unlabeled delivery when the issue has the factory label again', async () => {
    const id = await taskInIntake()
    issueNow = { state: 'open', labels: ['factory'] }

    const result = await record(delivery('unlabel', unlabeled()))

    expect(result).toMatchObject({ status: 'routed', code: 'issue_unlabeled' })
    expect(await stageOf(id)).toBe('intake')
    expect(await jobs()).toEqual([{ name: 'run-task', input: { taskId: id } }])
    expect((await lastIngress()).reason).toContain('nothing is cancelled')
  })

  it('cancels nothing for a closed delivery when the issue is open again', async () => {
    const id = await taskInIntake()
    issueNow = { state: 'open', labels: ['factory'] }

    await record(delivery('close', changed('closed')))

    expect(await stageOf(id)).toBe('intake')
    expect(await jobs()).toHaveLength(1)
  })

  it('takes no task for a labeled delivery when the issue was closed since', async () => {
    issueNow = { state: 'closed', labels: ['factory'] }

    const result = await record(delivery('d-1'))

    expect(result).toMatchObject({ status: 'ignored', code: 'issue_changed' })
    expect(await getDb().select().from(task)).toEqual([])
    expect(await jobs()).toEqual([])
    expect(await lastIngress()).toMatchObject({ outcome: 'ignored', code: 'issue_changed' })
  })

  it('does not start a cancelled task over when the issue lost the label again since', async () => {
    const id = await taskInIntake()
    await record(delivery('unlabel', unlabeled()))
    issueNow = { state: 'open', labels: [] }

    const result = await record(delivery('relabel', changed('labeled')))

    expect(result).toMatchObject({ status: 'ignored', code: 'issue_changed' })
    expect(await stageOf(id)).toBe('cancelled')
    expect(await jobs()).toEqual([])
  })

  it('records nothing and changes no task when the issue cannot be read, so the delivery can come again', async () => {
    const id = await taskInIntake()
    issueNow = new Error('GitHub answered 502')

    await expect(record(delivery('unlabel', unlabeled()))).rejects.toThrow('GitHub answered 502')
    await expect(record(delivery('d-2', labeled(8)))).rejects.toThrow('GitHub answered 502')

    expect(await stageOf(id)).toBe('intake')
    expect(await getDb().select().from(task)).toHaveLength(1)
    const [{ n }] = await getDb().select({ n: count() }).from(ingress)
    expect(n).toBe(1)

    issueNow = undefined
    const again = await record(delivery('unlabel', unlabeled()))
    expect(again).toMatchObject({ status: 'routed' })
    expect(await stageOf(id)).toBe('cancelled')
  })

  it('reads nothing for a redelivery, a reopen or a close with no task to cancel', async () => {
    await taskInIntake()
    await record(delivery('take'))
    await record(delivery('reopen', changed('reopened')))
    await record(
      delivery('other', changed('closed', { issue: { number: 8, title: 'Other', labels: [] } })),
    )

    expect(reads).toEqual(['paulo/app#7'])
  })
})

describe('a pull request the factory did not open', () => {
  const SHA = 'a'.repeat(40)
  const pull = (
    over: { sha?: string; association?: string; ref?: string; repo?: string } = {},
  ) => ({
    action: 'opened',
    number: 12,
    pull_request: {
      title: 'Add a retry',
      body: 'Fixes the flake',
      draft: false,
      user: { login: 'ana', type: 'User' },
      author_association: over.association ?? 'COLLABORATOR',
      head: {
        sha: over.sha ?? SHA,
        ref: over.ref ?? 'ana/retry',
        repo: { full_name: over.repo ?? 'ana/app' },
      },
      base: { ref: 'main' },
    },
    repository: { full_name: 'paulo/app' },
  })
  const send = (id: string, payload: unknown) =>
    record(delivery(id, payload, 'pull_request'), queue)
  const reviewJobs = async () => (await jobs()).filter((j) => j.name === 'review-pull-request')
  const on = () =>
    getPool().query(
      "update repository set review_external_pulls = true where full_name = 'paulo/app'",
    )

  it('queues nothing while the setting is off', async () => {
    await send('d-1', pull())
    expect(await reviewJobs()).toEqual([])
  })

  it('queues one review job for a commit, however many times it is delivered', async () => {
    await on()
    await send('d-1', pull())
    await send('d-2', pull())
    expect(await reviewJobs()).toHaveLength(1)
  })

  it('queues another for a new head commit', async () => {
    await on()
    await send('d-1', pull())
    await send('d-2', { ...pull({ sha: 'b'.repeat(40) }), action: 'synchronize' })
    expect(await reviewJobs()).toHaveLength(2)
  })

  it('queues nothing for the factory own branch or an author without write access', async () => {
    await on()
    await send('d-1', pull({ ref: 'factory/467', repo: 'paulo/app' }))
    await send('d-2', pull({ association: 'NONE' }))
    expect(await reviewJobs()).toEqual([])
  })
})

describe('a review whose send-back GitHub refuses to turn auto-merge off for (#1083)', () => {
  const review = (id = 77): unknown => ({
    action: 'submitted',
    review: {
      id,
      user: { login: 'alice', type: 'User' },
      author_association: 'OWNER',
      body: 'this misses the empty-input case',
      state: 'commented',
    },
    pull_request: { number: 12, head: { sha: 'abc' } },
    repository: { full_name: 'paulo/app' },
  })

  /** A task waiting for the checks of its pull request 12, with auto-merge on and no job queued. */
  async function waitingForCi() {
    await record(delivery('take'))
    const [{ id }] = await getDb().select().from(task)
    await getPool().query(
      "update task set stage = 'done', head_sha = 'abc', awaiting_ci_sha = 'abc', pull_request_url = $1 where id = $2",
      ['https://github.com/paulo/app/pull/12', id],
    )
    await getPool().query('delete from loopzero_jobs')
    const api = new FakeGithub()
    const repo = api.repo('paulo/app').prepare()
    repo.heads.set('factory/7', 'abc')
    const pull = repo.pullRequest({
      number: 12,
      headRef: 'factory/7',
      baseRef: 'workspace',
      autoMerge: true,
      autoMergeSha: 'abc',
    })
    github.api = api
    return { id, api, pull }
  }

  it('records the delivery and a finding with the review, and leaves the task as it was', async () => {
    const { id, api, pull } = await waitingForCi()
    api.fail('disableAutoMerge', githubAnswered(502, 'changing paulo/app#12'))

    const result = await record(delivery('r-1', review(), 'pull_request_review'))

    expect(result).toMatchObject({ status: 'routed', written: { done: 'reported', taskId: id } })
    expect(await getDb().select().from(ingress).where(eq(ingress.deliveryId, 'r-1'))).toHaveLength(
      1,
    )
    const [open] = await getDb().select().from(finding)
    expect(open).toMatchObject({
      subject: 'review_send_back',
      taskId: id,
      ref: 'https://github.com/paulo/app/pull/12',
      resolvedAt: null,
    })
    expect(open.detail).toContain('502')
    expect(open.detail).toContain('this misses the empty-input case')
    // The savepoint undid the send-back: same stage, same wait, no decision, no run.
    const [row] = await getDb().select().from(task).where(eq(task.id, id))
    expect(row).toMatchObject({ stage: 'done', awaitingCiSha: 'abc' })
    expect(await getDb().select().from(decision)).toEqual([])
    expect(await jobs()).toEqual([])
    expect(pull.autoMerge).toBe(true)
  })

  it('ends the finding once a later review is sent back', async () => {
    const { id, api, pull } = await waitingForCi()
    api.fail('disableAutoMerge', githubAnswered(502, 'changing paulo/app#12'), { times: 1 })
    await record(delivery('r-1', review(77), 'pull_request_review'))

    const result = await record(delivery('r-2', review(78), 'pull_request_review'))

    expect(result).toMatchObject({ written: { done: 'sent_back', taskId: id } })
    const [closed] = await getDb().select().from(finding)
    expect(closed.resolvedAt).not.toBeNull()
    expect(await jobs()).toHaveLength(1)
    expect(pull.autoMerge).toBe(false)
  })
})

it('does not read GitHub or queue a run for disabled intake', async () => {
  await getPool().query(
    "insert into configuration_revision(repository_id,section,state,value) select id,'triggers','active',$1 from repository",
    [{ issue_labeled: { enabled: false } }],
  )
  expect(await record(delivery('disabled'))).toMatchObject({
    status: 'ignored',
    code: 'trigger_disabled',
  })
  expect(reads).toEqual([])
  expect((await getPool().query('select * from loopzero_jobs')).rows).toEqual([])
})

describe('a delivery while the rate limit is spent (#1926)', () => {
  const SECRET = 'test-secret'
  const signed = (id: string, payload: unknown): Request => {
    const body = JSON.stringify(payload)
    return new Request('http://localhost/api/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': id,
        'x-github-event': 'issues',
        'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
      },
      body,
    })
  }
  /** GitHub as it answers once the installation's hour is spent: 403, nothing left. */
  let spent = true
  const github403 = async (url: string) =>
    spent
      ? new Response('{"message":"API rate limit exceeded for installation."}', {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-limit': '5000',
            'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 600),
            'x-ratelimit-resource': 'core',
          },
        })
      : new Response(
          JSON.stringify({
            number: Number(/issues\/(\d+)$/.exec(url)![1]),
            title: 'Fix it',
            body: '',
            state: 'open',
            labels: [{ name: 'factory' }],
          }),
          { status: 200 },
        )
  const readIssue = async (repo: string, number: number) =>
    currentIssueOf(repo, await fetchIssue(repo, number, 'ghs_t', github403, async () => {}))
  const recordReal = (d: Delivery) => recordAndQueue(d, queue, undefined, readIssue)
  beforeEach(() => {
    spent = true
  })

  it('answers 2xx and records the delivery when GitHub answers 403 for the rate limit', async () => {
    const response = await handleGithubDelivery(signed('d-limit', labeled()), {
      secret: SECRET,
      record: recordReal,
    })

    expect(response.status).toBeGreaterThanOrEqual(200)
    expect(response.status).toBeLessThan(300)
    expect(await response.json()).toMatchObject({ status: 'ignored', code: DEFERRED_READ })
    const [row] = await getDb().select().from(ingress)
    expect(row).toMatchObject({ deliveryId: 'd-limit', outcome: 'ignored', code: DEFERRED_READ })
    expect(row.reason).toContain('rate limit')
    expect(await getDb().select().from(task)).toEqual([])
    expect(await jobs()).toEqual([])
  })

  it('takes the task on the next pass once the budget is back, and only once', async () => {
    await recordReal(delivery('d-limit'))

    // Still spent: the delivery stays deferred and nothing is taken.
    const again = await replayDeferred({ db: getDb(), record: recordReal, gate: createRateGate() })
    expect(again.deferred).toEqual(['d-limit'])
    expect(await getDb().select().from(task)).toEqual([])

    spent = false
    const replay = await replayDeferred({ db: getDb(), record: recordReal, gate: createRateGate() })

    expect(replay).toEqual({ replayed: ['d-limit'], deferred: [], errors: [] })
    const [created] = await getDb().select().from(task)
    expect(created).toMatchObject({ repository: 'paulo/app', issueNumber: 7 })
    expect(await jobs()).toEqual([{ name: 'run-task', input: { taskId: created.id } }])
    expect((await getDb().select().from(ingress))[0]).toMatchObject({
      outcome: 'task_created',
      code: 'issue_labeled',
    })

    // Applied: a redelivery or a later pass changes nothing more.
    expect(await recordReal(delivery('d-limit'))).toEqual({ status: 'duplicate' })
    expect(
      (await replayDeferred({ db: getDb(), record: recordReal, gate: createRateGate() })).replayed,
    ).toEqual([])
  })

  it('waits while the installation budget is under its reserve', async () => {
    await recordReal(delivery('d-limit'))
    const gate = createRateGate()
    gate.observe('installation:core', {
      remaining: 10,
      limit: 5000,
      resetAt: new Date(Date.now() + 600_000),
    })
    const read = vi.fn(recordReal)

    expect(await replayDeferred({ db: getDb(), record: read, gate })).toEqual({
      replayed: [],
      deferred: [],
      errors: [],
    })
    expect(read).not.toHaveBeenCalled()
  })
})
