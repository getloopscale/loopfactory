import { spawn } from 'node:child_process'
import { once } from 'node:events'

import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { Sandbox } from 'e2b'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  codeSession,
  finding,
  ingress,
  lineIncident,
  question,
  stageEvent,
  task,
  watch,
} from '../db/schema'

import { e2bSandboxProvider } from './e2b-sandbox'
import { FakeSandbox } from './fake-sandbox'
import type { SandboxOwner } from './sandbox'
import {
  beat,
  identityOf,
  LEASE_BEAT_MS,
  THIS_PROCESS,
  type ProcessIdentity,
} from './sandbox-lease'
import { metadataFor } from './sandbox-reaper'
import { pauseOnRefusal } from './provider-pause-store'
import { MAX_RUN_MINUTES } from '../../shared/panel'

import { detect, supervise } from './supervise'

const NOW = new Date('2026-11-04T12:00:00Z')
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000)
const now = () => NOW

// The queue table the LoopZero worker creates on its first start.
const JOBS = `create table if not exists loopzero_jobs (
  id text primary key, name text not null, input jsonb not null, attempts integer not null default 0,
  max_attempts integer not null default 1, available_at timestamptz not null default now(),
  locked_until timestamptz, traceparent text, idempotency_key text, created_at timestamptz not null default now(),
  lease_token text, last_error text, failed_at timestamptz)`

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await getPool().query(JOBS)
})
beforeEach(async () => {
  await getPool().query(JOBS)
  await getPool().query(
    'truncate table code_session, setting, line_incident, sandbox_lease, finding, agent_run, watch, delivery, decision, question, review, evidence, stage_event, task, ingress, loopzero_jobs restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

let seeded = 0
async function seed(stage: string, lastEventMinutesAgo: number): Promise<number> {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `s-${++seeded}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'c',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: 'paulo/app',
      issueNumber: seeded,
      issueTitle: 'T',
      stage: stage as never,
    })
    .returning({ id: task.id })
  await db
    .insert(stageEvent)
    .values({ taskId: t.id, stage: stage as never, at: minutesAgo(lastEventMinutesAgo) })
  return t.id
}

const job = (name: string, input: object, failed = false) =>
  getPool().query(
    'insert into loopzero_jobs (id, name, input, failed_at, last_error) values ($1, $2, $3, $4, $5)',
    [
      `j-${Math.random()}`,
      name,
      JSON.stringify(input),
      failed ? new Date() : null,
      failed ? 'boom' : null,
    ],
  )

const keys = async (over: Parameters<typeof detect>[0] extends infer D ? Partial<D> : never = {}) =>
  (await detect({ db: getDb(), now, ...over })).found.map((f) => f.key).sort()

describe('stalled work', () => {
  it('flags a run that has been silent longer than any run should take', async () => {
    const stuck = await seed('build', 50)
    await seed('build', 10)
    expect(await keys()).toEqual([`stalled:run:${stuck}`])
    const [found] = (await detect({ db: getDb(), now })).found
    expect(found).toMatchObject({ kind: 'stalled', subject: 'run', taskId: stuck })
    expect(found.detail).toContain('in build and silent for 50 minutes')
  })

  it('leaves alone a silent run whose worker still holds its job, up to the longest a run may take', async () => {
    const waiting = await seed('sandbox', 75)
    const held = (taskId: number, minutesAhead: number) =>
      getPool().query(
        'insert into loopzero_jobs (id, name, input, locked_until) values ($1, $2, $3, $4)',
        [
          `j-${Math.random()}`,
          'run-task',
          JSON.stringify({ taskId }),
          new Date(NOW.getTime() + minutesAhead * 60_000),
        ],
      )
    await held(waiting, 2)
    const expired = await seed('sandbox', 75)
    await held(expired, -2)
    expect(await keys()).toEqual([`stalled:run:${expired}`])
  })

  it('flags a silent run when only a job that does not run it is held for the task', async () => {
    const stuck = await seed('build', 50)
    for (const name of ['conversation', 'export-trace'])
      await getPool().query(
        'insert into loopzero_jobs (id, name, input, locked_until) values ($1, $2, $3, $4)',
        [`j-${name}`, name, JSON.stringify({ taskId: stuck }), new Date(NOW.getTime() + 60_000)],
      )
    expect(await keys()).toEqual([`stalled:run:${stuck}`])
  })

  it('leaves alone work in pr whose evaluation waits in the queue or runs, and flags it once the evaluation failed', async () => {
    const queued = await seed('pr', 90)
    await job('evaluate-change', { taskId: queued, sha: 'a', eventId: 1 })
    const running = await seed('pr', 90)
    await getPool().query(
      'insert into loopzero_jobs (id, name, input, locked_until) values ($1, $2, $3, $4)',
      [
        'j-evaluating',
        'evaluate-change',
        JSON.stringify({ taskId: running, sha: 'b', eventId: 2 }),
        new Date(NOW.getTime() + 60_000),
      ],
    )
    const failed = await seed('pr', 90)
    await job('evaluate-change', { taskId: failed, sha: 'c', eventId: 3 }, true)
    expect(await keys()).toEqual([`stalled:run:${failed}`])
  })

  it('flags a held run once it is silent past the longest a run may take', async () => {
    const forever = await seed('build', MAX_RUN_MINUTES + 5)
    await getPool().query(
      'insert into loopzero_jobs (id, name, input, locked_until) values ($1, $2, $3, $4)',
      [
        'j-forever',
        'run-task',
        JSON.stringify({ taskId: forever }),
        new Date(NOW.getTime() + 60_000),
      ],
    )
    expect(await keys()).toEqual([`stalled:run:${forever}`])
  })

  it('flags a run stalled while planning', async () => {
    const stuck = await seed('plan', 50)
    expect(await keys()).toEqual([`stalled:run:${stuck}`])
  })

  it('looks at every stage where a run is alive, and at none where nothing should be moving', async () => {
    for (const stage of ['sandbox', 'plan', 'push', 'verify', 'review', 'pr']) await seed(stage, 90)
    expect(await keys()).toHaveLength(6)
    await getPool().query('truncate table stage_event, task, ingress restart identity cascade')
    for (const stage of ['waiting', 'done', 'released', 'handoff', 'failed']) await seed(stage, 600)
    expect(await keys()).toEqual([])
  })

  it('reads every event of a watched task, whatever stage the event names', async () => {
    const id = await seed('build', 90)
    expect(await keys()).toEqual([`stalled:run:${id}`])
    await getDb()
      .insert(stageEvent)
      .values({ taskId: id, stage: 'sandbox', at: minutesAgo(1) })
    expect(await keys()).toEqual([])
  })
})

describe('a task queued with no job to run it', () => {
  it('flags it when no job is left, or the job failed, after the pickup time', async () => {
    const lost = await seed('intake', 15)
    const failed = await seed('intake', 15)
    await job('run-task', { taskId: failed }, true)

    const { found } = await detect({ db: getDb(), now })

    expect(found.map((f) => f.key).sort()).toEqual([
      `orphaned:queued_run:${lost}`,
      `orphaned:queued_run:${failed}`,
    ])
    expect(found.find((f) => f.taskId === failed)?.detail).toContain('failed: boom')
    expect(found.find((f) => f.taskId === lost)?.detail).toContain('no job is left to run it')
  })

  it('leaves alone a task whose job is still waiting, and one that was queued a moment ago', async () => {
    const queued = await seed('intake', 15)
    await job('run-task', { taskId: queued })
    await seed('intake', 2)
    expect(await keys()).toEqual([])
  })

  it('leaves alone a task whose old failed job is kept beside a new one still waiting', async () => {
    const first = await seed('intake', 15)
    await job('run-task', { taskId: first }, true)
    await job('run-task', { taskId: first })
    const second = await seed('intake', 15)
    await job('run-task', { taskId: second })
    await job('run-task', { taskId: second }, true)
    expect(await keys()).toEqual([])
  })

  it('does not call a task orphaned when there is no queue table to check', async () => {
    await seed('intake', 15)
    await getPool().query('drop table loopzero_jobs')
    const { found, checked } = await detect({ db: getDb(), now })
    expect(found).toEqual([])
    expect(checked.has('queued_run')).toBe(false)
  })
})

/** A queued run-task job of a task, created and due at the given times; `held` puts it at 'infinity'. */
const queuedRun = (taskId: number, queuedMinutesAgo: number, held = false) =>
  getPool().query(
    `insert into loopzero_jobs (id, name, input, created_at, available_at)
     values ($1, 'run-task', $2, $3, $4)`,
    [
      `j-${Math.random()}`,
      JSON.stringify(
        held ? { taskId, heldFrom: minutesAgo(queuedMinutesAgo).toISOString() } : { taskId },
      ),
      minutesAgo(queuedMinutesAgo),
      held ? 'infinity' : minutesAgo(queuedMinutesAgo),
    ],
  )

describe('a repository whose queued runs nobody starts', () => {
  it('flags the repository once its runs waited an hour with none started, naming the hold', async () => {
    const first = await seed('intake', 90)
    const second = await seed('intake', 80)
    await queuedRun(first, 90, true)
    await queuedRun(second, 80, true)

    const { found, checked } = await detect({ db: getDb(), now })

    const stalled = found.find((f) => f.key === 'stalled:queue:paulo/app')
    expect(stalled).toMatchObject({
      kind: 'stalled',
      subject: 'queue',
      taskId: first,
      ref: 'paulo/app',
    })
    expect(stalled?.detail).toContain('2 queued runs of paulo/app, none started for 90 minutes')
    expect(stalled?.detail).toContain('the coordinator holds them')
    expect(checked.has('queue')).toBe(true)
  })

  it('names a stopped line of the repository', async () => {
    const waiting = await seed('intake', 90)
    await queuedRun(waiting, 90, true)
    await getDb().insert(lineIncident).values({
      repository: 'paulo/app',
      cause: 'promotion_red',
      surface: 'workspace -> develop',
      issueNumber: 77,
      issueUrl: 'https://github.com/paulo/app/issues/77',
      lastSha: 'abc',
    })

    const { found } = await detect({ db: getDb(), now })

    expect(found.find((f) => f.subject === 'queue')?.detail).toContain(
      'the line is stopped (workspace -> develop, fix #77)',
    )
  })

  it('says no worker takes due runs when nothing started anywhere', async () => {
    const waiting = await seed('intake', 90)
    await queuedRun(waiting, 90)

    const { found } = await detect({ db: getDb(), now })

    expect(found.find((f) => f.subject === 'queue')?.detail).toContain(
      'no run started in any repository',
    )
  })

  it('leaves alone a repository whose runs keep starting', async () => {
    const waiting = await seed('intake', 90)
    await queuedRun(waiting, 90)
    await seed('sandbox', 10)

    expect(await keys()).not.toContain('stalled:queue:paulo/app')
  })

  it('leaves alone runs queued for later, as a retry or a paused provider queues them', async () => {
    const waiting = await seed('intake', 90)
    await getPool().query(
      `insert into loopzero_jobs (id, name, input, created_at, available_at) values ('later', 'run-task', $1, $2, $3)`,
      [JSON.stringify({ taskId: waiting }), minutesAgo(90), minutesAgo(-30)],
    )

    expect(await keys()).not.toContain('stalled:queue:paulo/app')
  })
})

describe('due runs no worker takes (#1253)', () => {
  it('flags them after 15 minutes with no run started anywhere, and resolves it once a run starts', async () => {
    const waiting = await seed('intake', 15)
    await queuedRun(waiting, 15)

    const first = await supervise({ db: getDb(), now })
    expect(first.opened).toContain('stalled:queue:paulo/app')
    const [open] = await getDb()
      .select()
      .from(finding)
      .where(eq(finding.key, 'stalled:queue:paulo/app'))
    expect(open.detail).toContain('1 queued run of paulo/app, none started for 15 minutes')
    expect(open.detail).toContain('check that the workers are running')

    await seed('sandbox', 1)
    const second = await supervise({ db: getDb(), now })
    expect(second.resolved).toContain('stalled:queue:paulo/app')
  })

  it('flags them when the last run anywhere started 20 minutes ago (#1253)', async () => {
    const waiting = await seed('intake', 90)
    await queuedRun(waiting, 90)
    await seed('sandbox', 20)

    const { found } = await detect({ db: getDb(), now })

    expect(found.find((f) => f.key === 'stalled:queue:paulo/app')?.detail).toContain(
      'no run started in any repository for 20 minutes: check that the workers are running',
    )
  })

  it('flags them once the pause of the sandbox provider has ended, though it is still stored', async () => {
    const waiting = await seed('intake', 20)
    await queuedRun(waiting, 20)
    await pauseOnRefusal(getDb(), '403: team is blocked: credit_exhausted', minutesAgo(30))

    const { found } = await detect({ db: getDb(), now })

    const stalled = found.find((f) => f.key === 'stalled:queue:paulo/app')
    expect(stalled?.detail).toContain('check that the workers are running')
    expect(stalled?.detail).not.toContain('sandbox provider refused')
  })

  it('flags them while the pause of the sandbox provider holds, naming the pause rather than the workers (#2026)', async () => {
    const waiting = await seed('intake', 20)
    await queuedRun(waiting, 20)
    await pauseOnRefusal(getDb(), '403: team is blocked: credit_exhausted', minutesAgo(5))

    const { found } = await detect({ db: getDb(), now })

    const stalled = found.find((f) => f.key === 'stalled:queue:paulo/app')
    expect(stalled?.detail).toContain('sandbox provider refused')
    expect(stalled?.detail).not.toContain('check that the workers are running')
  })

  it('waits the idle limit before flagging them', async () => {
    const waiting = await seed('intake', 14)
    await queuedRun(waiting, 14)

    expect(await keys()).not.toContain('stalled:queue:paulo/app')
  })

  it('leaves them alone while runs keep starting', async () => {
    const waiting = await seed('intake', 20)
    await queuedRun(waiting, 20)
    await seed('sandbox', 10)

    expect(await keys()).not.toContain('stalled:queue:paulo/app')
  })

  it('leaves held runs to the hour limit', async () => {
    const waiting = await seed('intake', 20)
    await queuedRun(waiting, 20, true)

    expect(await keys()).not.toContain('stalled:queue:paulo/app')
  })
})

describe('approved work in merge with no job to merge it', () => {
  it('flags it, as a queued task is, when the merge-task job is gone or failed after the pickup time', async () => {
    const lost = await seed('merge', 15)
    const failed = await seed('merge', 15)
    await job('merge-task', { taskId: failed, sha: 'abc123def' }, true)

    const { found } = await detect({ db: getDb(), now })

    expect(found.map((f) => f.key).sort()).toEqual([
      `orphaned:queued_run:${lost}`,
      `orphaned:queued_run:${failed}`,
    ])
    expect(found.find((f) => f.taskId === lost)?.detail).toContain('no job is left to merge it')
    expect(found.find((f) => f.taskId === failed)?.detail).toContain(
      'the job that should merge it failed: boom',
    )
  })

  it('leaves alone a merge whose job still waits, however long the queue keeps it', async () => {
    const waiting = await seed('merge', 90)
    await job('merge-task', { taskId: waiting, sha: 'abc123def' })
    await seed('merge', 2)
    expect(await keys()).toEqual([])
  })

  it('does not take a run-task job for the job that merges', async () => {
    const merging = await seed('merge', 15)
    await job('run-task', { taskId: merging })
    expect(await keys()).toEqual([`orphaned:queued_run:${merging}`])
  })
})

describe('an answer nobody resumed', () => {
  async function answered(minutes: number, resumed = false) {
    const id = await seed('waiting', minutes + 30)
    const [q] = await getDb()
      .insert(question)
      .values({
        taskId: id,
        body: 'A or B?',
        commentId: '1',
        snapshotId: `snap-${id}`,
        sessionId: 's',
        harness: 'h',
        repoDir: '/r',
        baseSha: 'b',
        attempt: 1,
        costUsd: 0,
        answer: 'B',
        answeredBy: 'paulo',
        answeredAt: minutesAgo(minutes),
        resumedAt: resumed ? minutesAgo(minutes - 1) : null,
      })
      .returning({ id: question.id })
    return { taskId: id, questionId: q.id }
  }

  it('flags an answer with no resume job after the pickup time', async () => {
    const { taskId, questionId } = await answered(20)
    const { found } = await detect({ db: getDb(), now })
    expect(found).toMatchObject([
      {
        key: `orphaned:answer_resume:${questionId}`,
        subject: 'answer_resume',
        taskId,
        ref: String(questionId),
      },
    ])
    expect(found[0].detail).toContain('answered 20 minutes ago')
  })

  it('leaves alone an answer that has its job, was resumed, or is recent', async () => {
    const withJob = await answered(20)
    await job('resume-task', { taskId: withJob.taskId, questionId: withJob.questionId })
    await answered(20, true)
    await answered(3)
    expect(await keys()).toEqual([])
  })
})

describe('a revert that never finished', () => {
  it('flags a watch stuck in reverting long after the watch window', async () => {
    const id = await seed('released', 300)
    const insert = (status: 'reverting' | 'watching', startedAt: Date) =>
      getDb()
        .insert(watch)
        .values({
          taskId: id,
          repository: 'paulo/app',
          sha: 'm',
          pullRequestNumber: 1,
          status,
          startedAt,
        })
        .returning({ id: watch.id })
    const [stuck] = await insert('reverting', minutesAgo(200))
    await insert('reverting', minutesAgo(20))
    await insert('watching', minutesAgo(200))
    expect(await keys()).toEqual([`orphaned:revert:${stuck.id}`])
  })
})

describe('snapshots nothing needs', () => {
  const snap = (id: string, minutes: number) => ({
    id,
    createdAt: minutesAgo(minutes),
    sizeBytes: 823_000_000,
  })

  it('flags an old snapshot no waiting question refers to, and keeps the ones in use', async () => {
    const id = await seed('waiting', 60)
    await getDb().insert(question).values({
      taskId: id,
      body: 'q',
      commentId: '1',
      snapshotId: 'snap-in-use',
      sessionId: 's',
      harness: 'h',
      repoDir: '/r',
      baseSha: 'b',
      attempt: 1,
      costUsd: 0,
    })
    const found = (
      await detect({
        db: getDb(),
        now,
        listSnapshots: async () => [
          snap('snap-in-use', 60),
          snap('snap-orphan', 60),
          snap('snap-new', 1),
        ],
      })
    ).found
    expect(found).toMatchObject([
      { key: 'orphaned:snapshot:snap-orphan', ref: 'snap-orphan', taskId: null },
    ])
    expect(found[0].detail).toContain('823 MB')
  })

  it('counts a snapshot as an orphan once its question was resumed', async () => {
    const id = await seed('build', 5)
    await getDb()
      .insert(question)
      .values({
        taskId: id,
        body: 'q',
        commentId: '1',
        snapshotId: 'snap-done',
        sessionId: 's',
        harness: 'h',
        repoDir: '/r',
        baseSha: 'b',
        attempt: 1,
        costUsd: 0,
        resumedAt: minutesAgo(30),
      })
    expect(await keys({ listSnapshots: async () => [snap('snap-done', 90)] })).toEqual([
      'orphaned:snapshot:snap-done',
    ])
  })

  it('keeps the snapshot of a resumed question whose resume job is still live, as it can be given back', async () => {
    const id = await seed('build', 5)
    const [q] = await getDb()
      .insert(question)
      .values({
        taskId: id,
        body: 'q',
        commentId: '1',
        snapshotId: 'snap-resuming',
        sessionId: 's',
        harness: 'h',
        repoDir: '/r',
        baseSha: 'b',
        attempt: 1,
        costUsd: 0,
        resumedAt: minutesAgo(30),
      })
      .returning({ id: question.id })
    await job('resume-task', { taskId: id, questionId: q.id })
    expect(await keys({ listSnapshots: async () => [snap('snap-resuming', 90)] })).toEqual([])
  })

  it('keeps the snapshot of a stopped code session and flags the one of an ended session', async () => {
    const row = (id: string, state: 'stopped' | 'ended') => ({
      id,
      title: 't',
      repository: 'acme/app',
      baseBranch: 'workspace',
      workBranch: `code/${id}`,
      harness: 'codex',
      mode: 'code' as const,
      state,
      snapshotId: `snap-${id}`,
    })
    await getDb()
      .insert(codeSession)
      .values([row('kept', 'stopped'), row('freed', 'ended')])
    try {
      expect(
        await keys({
          listSnapshots: async () => [snap('snap-kept', 90), snap('snap-freed', 90)],
        }),
      ).toEqual(['orphaned:snapshot:snap-freed'])
    } finally {
      // Other suites leave events that reference a session, so a plain delete of the sessions is refused.
      await getPool().query('truncate table code_session cascade')
    }
  })
})

describe('snapshots on E2B, which gives no creation time or size', () => {
  it('flags one nothing refers to once the grace period after it was first seen has passed', async () => {
    const id = await seed('waiting', 60)
    await getDb().insert(question).values({
      taskId: id,
      body: 'q',
      commentId: '1',
      snapshotId: 'snap-in-use',
      sessionId: 's',
      harness: 'h',
      repoDir: '/r',
      baseSha: 'b',
      attempt: 1,
      costUsd: 0,
    })
    const listed = vi.spyOn(Sandbox, 'listSnapshots').mockImplementation(() => {
      const page = { hasNext: true, nextItems: async () => [] as object[] }
      page.nextItems = async () => {
        page.hasNext = false
        return [
          { snapshotId: 'snap-in-use', names: [] },
          { snapshotId: 'snap-orphan', names: [] },
        ]
      }
      return page as never
    })
    try {
      const provider = e2bSandboxProvider({ E2B_API_KEY: 'k' })
      // No store given: the first-seen times are kept in the database, shared by every process.
      const pass = (at: Date) =>
        detect({
          db: getDb(),
          now: () => at,
          listSnapshots: provider.listSnapshots!.bind(provider),
        })

      const first = await pass(NOW)
      expect(first.checked.has('snapshot')).toBe(true)
      expect(first.found).toEqual([])

      const later = await pass(new Date(NOW.getTime() + 40 * 60_000))
      expect(later.found).toMatchObject([
        { key: 'orphaned:snapshot:snap-orphan', ref: 'snap-orphan', taskId: null },
      ])
      expect(later.found[0].detail).toBe('a snapshot that no waiting question needs')
    } finally {
      listed.mockRestore()
    }
  })
})

describe('supervise', () => {
  it('opens a finding, keeps it while it is true, and resolves it when it is gone', async () => {
    const id = await seed('build', 50)

    const first = await supervise({ db: getDb(), now })
    expect(first).toMatchObject({ opened: [`stalled:run:${id}`], resolved: [], open: 1 })
    const [opened] = await getDb().select().from(finding)
    expect(opened).toMatchObject({ kind: 'stalled', subject: 'run', taskId: id, resolvedAt: null })

    const later = () => new Date(NOW.getTime() + 5 * 60_000)
    const second = await supervise({ db: getDb(), now: later })
    expect(second.opened).toEqual([])
    const [seen] = await getDb().select().from(finding)
    expect(seen.firstSeenAt.getTime()).toBe(opened.firstSeenAt.getTime())
    expect(seen.lastSeenAt.getTime()).toBe(later().getTime())

    await getDb().update(task).set({ stage: 'failed' }).where(eq(task.id, id))
    const third = await supervise({ db: getDb(), now: later })
    expect(third).toMatchObject({ resolved: [`stalled:run:${id}`], open: 0 })
    expect((await getDb().select().from(finding))[0].resolvedAt).not.toBeNull()
  })

  it('starts a finding over, with a new first-seen time, when the problem comes back', async () => {
    const id = await seed('build', 50)
    await supervise({ db: getDb(), now })
    await getDb().update(task).set({ stage: 'failed' }).where(eq(task.id, id))
    await supervise({ db: getDb(), now })
    await getDb().update(task).set({ stage: 'build' }).where(eq(task.id, id))

    const back = () => new Date(NOW.getTime() + 60 * 60_000)
    const again = await supervise({ db: getDb(), now: back })

    expect(again.opened).toEqual([`stalled:run:${id}`])
    const [row] = await getDb().select().from(finding)
    expect(row.resolvedAt).toBeNull()
    expect(row.firstSeenAt.getTime()).toBe(back().getTime())
  })

  it('does not resolve a snapshot finding when it could not look at snapshots this time', async () => {
    await supervise({
      db: getDb(),
      now,
      listSnapshots: async () => [{ id: 'snap-x', createdAt: minutesAgo(90), sizeBytes: 1 }],
    })

    const blind = await supervise({ db: getDb(), now })

    expect(blind.resolved).toEqual([])
    expect((await getDb().select().from(finding))[0].resolvedAt).toBeNull()

    const sighted = await supervise({ db: getDb(), now, listSnapshots: async () => [] })
    expect(sighted.resolved).toEqual(['orphaned:snapshot:snap-x'])
  })
})

describe('snapshots nothing needs, across supervisors (#1966)', () => {
  const at = (m: number) => () => new Date(NOW.getTime() + m * 60_000)
  /** A provider like E2B: ids with no creation time, freed when asked, unless told to refuse. */
  function e2bLike(ids: string[]) {
    const listed = new Set(ids)
    const state = { refuse: false, deleted: [] as string[] }
    return {
      state,
      listSnapshots: async () => [...listed].map((id) => ({ id })),
      deleteSnapshot: async (id: string) => {
        if (state.refuse) throw new Error('a sandbox restored from it still runs')
        listed.delete(id)
        state.deleted.push(id)
      },
    }
  }

  it('two supervisors sharing the database open one finding, keep it while it is listed, and delete it after the grace period', async () => {
    const p = e2bLike(['jg1g4xi1flbu3ibz34yr'])
    // Two processes: nothing in memory is shared, only the database.
    const panel = (m: number) => supervise({ db: getDb(), now: at(m), ...p })
    const worker = (m: number) => supervise({ db: getDb(), now: at(m), ...p })

    expect(await panel(0)).toMatchObject({ opened: [], resolved: [] })
    expect(await worker(10)).toMatchObject({ opened: [], resolved: [] })

    // Past the grace period: the delete is refused for now, so the snapshot stays listed and its finding open.
    p.state.refuse = true
    const opened = await panel(31)
    expect(opened).toMatchObject({
      opened: ['orphaned:snapshot:jg1g4xi1flbu3ibz34yr'],
      resolved: [],
    })
    expect(opened.deleted).toBeUndefined()
    for (const [i, m] of [36, 41, 46].entries()) {
      const next = await (i % 2 ? panel : worker)(m)
      expect(next).toMatchObject({ opened: [], resolved: [] })
    }
    expect(await getDb().select().from(finding)).toHaveLength(1)

    p.state.refuse = false
    const freed = await worker(51)
    expect(freed.deleted).toEqual(['jg1g4xi1flbu3ibz34yr'])
    expect(freed.resolved).toEqual([])
    expect(p.state.deleted).toEqual(['jg1g4xi1flbu3ibz34yr'])

    const gone = await panel(56)
    expect(gone.resolved).toEqual(['orphaned:snapshot:jg1g4xi1flbu3ibz34yr'])
  })

  it('a failed listing resolves nothing', async () => {
    const p = e2bLike(['snap-x'])
    p.state.refuse = true
    await supervise({ db: getDb(), now: at(0), ...p })
    await supervise({ db: getDb(), now: at(31), ...p })

    const failed = await supervise({
      db: getDb(),
      now: at(36),
      listSnapshots: async () => {
        throw new Error('503')
      },
      deleteSnapshot: p.deleteSnapshot,
    })
    expect(failed.resolved).toEqual([])
    expect(failed.deleted).toBeUndefined()
    expect((await getDb().select().from(finding))[0].resolvedAt).toBeNull()

    // The failed pass kept the first-seen time: the next pass still finds the snapshot past its grace period.
    const again = await supervise({ db: getDb(), now: at(41), ...p })
    expect(again).toMatchObject({ opened: [], resolved: [] })
  })
})

describe('sandboxes nobody owns', () => {
  const spec = { egress: [{ domain: 'github.com' }], timeoutMs: 60_000 }
  /** A sandbox made by the fake provider, as the process `by` would have made it. */
  async function make(provider: FakeSandbox, owner: SandboxOwner, by: ProcessIdentity) {
    await provider.create({ ...spec, owner })
    const last = [...provider.up.values()].at(-1)!
    last.metadata = metadataFor(owner, by)
  }
  const pass = (provider: FakeSandbox, at: Date) =>
    supervise({
      db: getDb(),
      now: () => at,
      listSandboxes: () => provider.listSandboxes(),
      killSandbox: (id) => provider.killSandbox(id),
    })

  it('leaves no sandbox up after one pass once the evaluation process that made them was killed', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
      stdio: 'ignore',
    })
    await once(child, 'spawn')
    const evaluation = identityOf(child.pid!, 'killed-evaluation')
    await beat(getDb(), evaluation)
    await beat(getDb(), THIS_PROCESS)
    const taskId = await seed('build', 1)
    await getDb().update(task).set({ sandboxRun: 'run-1' }).where(eq(task.id, taskId))
    const provider = new FakeSandbox()
    await make(provider, { owner: 'eval', caseId: 'a', runId: 'r' }, evaluation)
    await make(provider, { owner: 'task', taskId, run: 'run-1' }, evaluation)
    await make(provider, { owner: 'eval', caseId: 'b', runId: 'r' }, THIS_PROCESS)

    // Killed a moment before the pass: its last beat is fresh, and only its exit says it is gone.
    child.kill('SIGKILL')
    await once(child, 'exit')
    const result = await pass(provider, new Date())

    expect(result.reaped?.map((k) => k.id)).toEqual(['sbx-1', 'sbx-2'])
    expect([...provider.up.keys()]).toEqual(['sbx-3'])
  })

  it('kills nothing whose process lives after a database outage longer than the lease window', async () => {
    const recovered = new Date()
    const lastBeat = new Date(recovered.getTime() - 10 * 60_000)
    const remote: ProcessIdentity = {
      lease: 'remote-worker',
      host: 'another-host',
      pid: 7,
      started: '1',
    }
    await beat(getDb(), THIS_PROCESS, lastBeat)
    await beat(getDb(), remote, lastBeat)
    const provider = new FakeSandbox()
    await make(provider, { owner: 'eval', caseId: 'a', runId: 'r' }, THIS_PROCESS)
    await make(provider, { owner: 'prove-checks', repository: 'a/b' }, remote)
    // Another application on the same account, with words the factory also uses: never the factory's to stop.
    provider.up.set('theirs', {
      id: 'theirs',
      startedAt: lastBeat,
      metadata: { owner: 'eval', lease: 'their-own-lease' },
    })

    // The first pass after the outage sees both leases quiet; the remote worker beats again before the next.
    const first = await pass(provider, recovered)
    await beat(getDb(), remote, new Date(recovered.getTime() + LEASE_BEAT_MS))
    const second = await pass(provider, new Date(recovered.getTime() + 5 * 60_000))

    expect(first.reaped).toBeUndefined()
    expect(second.reaped).toBeUndefined()
    expect([...provider.up.keys()]).toEqual(['sbx-1', 'sbx-2', 'theirs'])
  })

  it('kills the sandboxes of a process on another host that stays quiet a lease window after a pass suspected it', async () => {
    const at = new Date()
    const remote: ProcessIdentity = {
      lease: 'remote-gone',
      host: 'another-host',
      pid: 7,
      started: '1',
    }
    await beat(getDb(), remote, new Date(at.getTime() - 10 * 60_000))
    const provider = new FakeSandbox()
    await make(provider, { owner: 'eval', caseId: 'a', runId: 'r' }, remote)

    const first = await pass(provider, at)
    const second = await pass(provider, new Date(at.getTime() + 5 * 60_000))

    expect(first.reaped).toBeUndefined()
    expect(second.reaped?.map((k) => k.id)).toEqual(['sbx-1'])
    expect(provider.up.size).toBe(0)
  })
})
