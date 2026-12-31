import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import type { Database } from '../db'
import { coordinatorAction, evidence, stageEvent, task, watch } from '../db/schema'

import { inbox, lastStageEvents, listFailedTasks } from './queries'

type Read = { method: string; fields: number; table: unknown; where: SQL[] }

/**
 * A stand-in for the database: every read resolves to the rows `answer` gives for it, an empty list by
 * default, and is kept in `reads` with its table and conditions, so a test can count the queries.
 */
function fakeDb(answer: (read: Read) => unknown[] = () => []) {
  const reads: Read[] = []
  // `select(fields)` and `selectDistinctOn(keys, fields)`: `fields` counts whether a projection was given.
  const start =
    (method: string) =>
    (...args: unknown[]) => {
      const given = method === 'select' ? args.length : args.length - 1
      const read: Read = { method, fields: given > 0 ? 1 : 0, table: null, where: [] }
      reads.push(read)
      const chain: Record<string, unknown> = new Proxy(
        {},
        {
          get: (_, key) => {
            if (key === 'then')
              return (ok: (rows: unknown[]) => unknown) => Promise.resolve(answer(read)).then(ok)
            return (arg: unknown) => {
              if (key === 'from') read.table = arg
              if (key === 'where') read.where.push(arg as SQL)
              return chain
            }
          },
        },
      )
      return chain
    }
  const db = { select: start('select'), selectDistinctOn: start('selectDistinctOn') }
  return { db: db as unknown as Database, reads }
}

const NOW = new Date('2026-11-29T12:00:00Z')

const taskRow = (id: number, stage: string) => ({
  id,
  repository: 'paulo/app',
  issueNumber: id,
  source: 'github',
  displayIdentifier: null,
  issueTitle: `Task ${id}`,
  stage,
  pullRequestUrl: null,
  headSha: null,
  costUsd: null,
  createdAt: NOW,
  mergedSha: null,
  resolvedSha: null,
  awaitingCiSha: null,
})

const eventRow = (taskId: number, stage: string, detail: unknown, minutesAgo = 0) => ({
  id: taskId * 10,
  taskId,
  stage,
  detail,
  at: new Date(NOW.getTime() - minutesAgo * 60_000),
})

const sqlOf = (where: SQL) => {
  const { sql, params } = new PgDialect().sqlToQuery(where)
  return { sql, params }
}

describe('listFailedTasks', () => {
  it('reads only the tasks in failed', async () => {
    const { db, reads } = fakeDb()
    expect(await listFailedTasks(db)).toEqual([])
    const [read] = reads
    expect(read.table).toBe(task)
    expect(read.where.map(sqlOf)).toEqual([{ sql: '"task"."stage" = $1', params: ['failed'] }])
  })
})

describe('lastStageEvents', () => {
  it('reads nothing for no task', async () => {
    const { db, reads } = fakeDb()
    expect(await lastStageEvents(db, [])).toEqual(new Map())
    expect(reads).toEqual([])
  })

  it('reads the last event of every task in one query', async () => {
    const { db, reads } = fakeDb(() => [eventRow(1, 'failed', {}), eventRow(2, 'waiting', {})])
    const events = await lastStageEvents(db, [1, 2, 3])
    expect([...events.keys()]).toEqual([1, 2])
    expect(reads).toHaveLength(1)
    expect(reads[0].method).toBe('selectDistinctOn')
    expect(reads[0].table).toBe(stageEvent)
    expect(reads[0].where.map(sqlOf)).toEqual([
      { sql: '"stage_event"."task_id" in ($1, $2, $3)', params: [1, 2, 3] },
    ])
  })
})

describe('inbox', () => {
  /** A database with `count` failed tasks, each with its last event, and an escalation of the first. */
  const withTasks = (count: number) => {
    const ids = Array.from({ length: count }, (_, i) => i + 1)
    return fakeDb((read) => {
      if (read.table === task) return ids.map((id) => taskRow(id, id === 1 ? 'waiting' : 'failed'))
      if (read.table === coordinatorAction)
        return [{ id: 1, taskId: 2, outcome: 'escalated', reason: 'Escalated', at: NOW }]
      if (read.method === 'selectDistinctOn' && read.fields === 0)
        return ids.map((id) =>
          id === 1
            ? eventRow(id, 'waiting', { question: 'Which  branch?' }, 5)
            : eventRow(id, 'failed', { error: `Broke ${id}` }, 10),
        )
      return []
    })
  }

  it('runs as many queries for many cards as for one', async () => {
    const one = withTasks(2)
    await inbox(one.db)
    const many = withTasks(20)
    await inbox(many.db)
    expect(many.reads.length).toBe(one.reads.length)
  })

  it('takes each summary and time from the task last event', async () => {
    const { db } = withTasks(3)
    const items = await inbox(db)
    const view = items.map((i) => ({
      id: i.task.id,
      kind: i.kind,
      summary: i.summary,
      coordinatorReason: i.coordinatorReason,
      at: i.at,
    }))
    expect(view).toEqual(
      expect.arrayContaining([
        {
          id: 1,
          kind: 'question',
          summary: 'Which branch?',
          coordinatorReason: null,
          at: '2026-11-29T11:55:00.000Z',
        },
        {
          id: 2,
          kind: 'failed',
          summary: 'Broke 2',
          coordinatorReason: 'Escalated',
          at: '2026-11-29T11:50:00.000Z',
        },
        {
          id: 3,
          kind: 'failed',
          summary: 'Broke 3',
          coordinatorReason: null,
          at: '2026-11-29T11:50:00.000Z',
        },
      ]),
    )
    expect(view).toHaveLength(3)
  })

  it('names the checks that failed in the latest verification of each task (#1593)', async () => {
    const check = (id: number, taskId: number, sha: string, passed: boolean, name = 'test') => ({
      id,
      taskId,
      name,
      command: name === 'test' ? 'npm test' : 'npm ci',
      sha,
      passed,
      exitCode: passed ? 0 : 1,
      timedOut: false,
      output: passed ? '# pass 1' : 'ok 71 - fine\nnot ok 72 - always red\n# fail 1',
    })
    const { db, reads } = fakeDb((read) => {
      if (read.table === task) return [taskRow(1, 'waiting'), taskRow(2, 'failed')]
      if (read.table === evidence && read.method === 'selectDistinctOn')
        return [
          check(1, 1, 'c5357c3', true, 'install'),
          check(2, 1, 'c5357c3', false),
          check(3, 2, 'old', false),
          check(4, 2, 'new', true, 'install'),
        ]
      if (read.method === 'selectDistinctOn' && read.fields === 0)
        return [eventRow(1, 'waiting', { question: 'Keep the test?' }), eventRow(2, 'failed', {})]
      return []
    })
    const items = await inbox(db)
    expect(items.find((i) => i.task.id === 1)?.failedChecks).toEqual([
      {
        name: 'test',
        command: 'npm test',
        exitCode: 1,
        timedOut: false,
        excerpt: 'not ok 72 - always red',
      },
    ])
    // Task 2's newest commit passed every check it ran there: the older failure is not named.
    expect(items.find((i) => i.task.id === 2)?.failedChecks).toBeUndefined()
    // One read of the evidence for every card, with a projection, so it is never taken for the stage events.
    const read = reads.filter((r) => r.table === evidence && r.method === 'selectDistinctOn')
    expect(read).toHaveLength(1)
    expect(read[0].fields).toBe(1)
  })

  describe('main_red', () => {
    const watchRow = (
      id: number,
      status: 'red' | 'green',
      tag: string,
      hoursAgo: number,
      more: Record<string, unknown> = {},
    ) => ({
      id,
      taskId: 7,
      repository: 'paulo/app',
      sha: `sha${id}`,
      pullRequestNumber: id,
      tag,
      status,
      revertUrl: null,
      revertState: null,
      detail: status === 'red' ? 'failing: check' : null,
      startedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000),
      endedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000 + 60_000),
      acknowledgedAt: null,
      ...more,
    })
    type Row = ReturnType<typeof watchRow>

    /** A database with task 7, released, and these watches: the red ones and the green ones by their query. */
    const withWatches = (rows: Row[]) =>
      fakeDb((read) => {
        if (read.table === task) return [taskRow(7, 'released')]
        if (read.table === watch) {
          const params = read.where.flatMap((w) => sqlOf(w).params)
          if (params.includes('red')) return rows.filter((r) => r.status === 'red')
          if (params.includes('green')) return rows.filter((r) => r.status === 'green')
        }
        return []
      })

    const mainRed = async (rows: Row[]) =>
      (await inbox(withWatches(rows).db)).filter((i) => i.kind === 'main_red')

    it('leaves no main_red item for a red watch a later green release of the same branch ended (#1965)', async () => {
      expect(await mainRed([watchRow(1, 'red', 'v1', 5), watchRow(2, 'green', 'v2', 2)])).toEqual(
        [],
      )
    })

    it('keeps a red watch that only an earlier green release, or another repository, passed', async () => {
      const items = await mainRed([
        watchRow(1, 'green', 'v1', 8),
        watchRow(2, 'red', 'v2', 5),
        watchRow(3, 'green', 'v3', 2, { repository: 'paulo/other' }),
      ])
      expect(items.map((i) => i.summary)).toEqual([
        'The default branch went red after v2. No revert pull request could be opened. failing: check',
      ])
    })

    it('says a closed revert pull request is closed in the main_red summary (#1965)', async () => {
      const [item] = await mainRed([
        watchRow(1, 'red', 'v0.22.67', 5, {
          revertUrl: 'https://github.com/paulo/app/pull/1018',
          revertState: 'closed',
        }),
      ])
      expect(item.summary).toBe(
        'The default branch went red after v0.22.67. The revert pull request #1018 was closed without merging. failing: check',
      )
      expect(item.summary).not.toContain('is open')
    })

    it('says an open or merged revert pull request is so, and one never read is not called open', async () => {
      const url = 'https://github.com/paulo/app/pull/41'
      const summaries = (
        await mainRed([
          watchRow(1, 'red', 'v1', 5, { revertUrl: url, revertState: 'open' }),
          watchRow(2, 'red', 'v2', 4, { revertUrl: url, revertState: 'merged' }),
          watchRow(3, 'red', 'v3', 3, { revertUrl: url }),
        ])
      ).map((i) => i.summary)
      expect(summaries[0]).toContain('The revert pull request #41 is open.')
      expect(summaries[1]).toContain('The revert pull request #41 was merged.')
      expect(summaries[2]).toContain('its state has not been read yet')
    })
  })
})
