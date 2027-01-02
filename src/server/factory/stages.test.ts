import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import type { Database } from '../db'

import { enterStageFrom, notePushed, withToolGuard } from './stages'

/**
 * A database that answers the conditional update with the task in `stage`: the update matches only when that
 * stage is one the caller claims from, the way Postgres evaluates the `where`. It records what was written.
 */
function databaseWithTaskIn(stage: string) {
  const written = { sets: [] as unknown[], events: [] as unknown[], where: '' }
  const tx = {
    update: () => ({
      set: (values: unknown) => ({
        where: (condition: SQL) => ({
          returning: async () => {
            const query = new PgDialect().sqlToQuery(condition)
            written.where = query.sql
            if (!query.params.includes(stage)) return []
            written.sets.push(values)
            return [{ id: 7 }]
          },
        }),
      }),
    }),
    insert: () => ({ values: async (values: unknown) => void written.events.push(values) }),
  }
  const db = { transaction: async (work: (t: typeof tx) => unknown) => work(tx) }
  return { db: db as unknown as Database, written }
}

describe('enterStageFrom', () => {
  it('moves a task that is in one of the stages it claims from, and records one event', async () => {
    const { db, written } = databaseWithTaskIn('merge')

    const claimed = await enterStageFrom(db, 7, ['merge'], 'pr', { sha: 'abc' }, { headSha: 'abc' })

    expect(claimed).toBe(true)
    expect(written.sets).toEqual([{ stage: 'pr', headSha: 'abc' }])
    expect(written.events).toEqual([{ taskId: 7, stage: 'pr', detail: { sha: 'abc' } }])
    expect(written.where).toMatch(/"stage" in/)
  })

  it('leaves a task another transaction moved, and records no event', async () => {
    const { db, written } = databaseWithTaskIn('cancelled')

    const claimed = await enterStageFrom(db, 7, ['merge', 'pr'], 'failed', { error: 'boom' })

    expect(claimed).toBe(false)
    expect(written.sets).toEqual([])
    expect(written.events).toEqual([])
  })

  it('leaves a released task released when a job fails it from intake, waiting or merge', async () => {
    const { db, written } = databaseWithTaskIn('released')

    expect(await enterStageFrom(db, 7, ['intake', 'waiting', 'merge'], 'failed')).toBe(false)
    expect(written.events).toEqual([])
  })

  it('records an event with no detail as null', async () => {
    const { db, written } = databaseWithTaskIn('waiting')

    expect(await enterStageFrom(db, 7, ['waiting'], 'failed')).toBe(true)
    expect(written.events).toEqual([{ taskId: 7, stage: 'failed', detail: null }])
  })
})

describe('withToolGuard', () => {
  it('merges tool guard counts into a stage detail, by role, summing a later pass', () => {
    const once = withToolGuard({ attempt: 1 }, 'builder', { blocked: 1, modified: 2 })
    expect(once).toEqual({ attempt: 1, toolGuard: { builder: { blocked: 1, modified: 2 } } })
    const twice = withToolGuard(once, 'builder', { blocked: 1, modified: 0 })
    expect(twice).toEqual({ attempt: 1, toolGuard: { builder: { blocked: 2, modified: 2 } } })
    expect(withToolGuard(twice, 'reviewer', { blocked: 0, modified: 1 }).toolGuard).toEqual({
      builder: { blocked: 2, modified: 2 },
      reviewer: { blocked: 0, modified: 1 },
    })
    expect(withToolGuard(null, 'merger', { blocked: 1, modified: 0 })).toEqual({
      toolGuard: { merger: { blocked: 1, modified: 0 } },
    })
  })
})

/** A database whose newest `push` event of the task is `event`, or none; it records each update. */
function databaseWithPush(event: { id: number; detail: unknown } | undefined) {
  const updates: { set: unknown; where: string; params: unknown[] }[] = []
  const reads: { where: string; params: unknown[] }[] = []
  const db = {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => ({
          orderBy: () => ({
            limit: async () => {
              const query = new PgDialect().sqlToQuery(condition)
              reads.push({ where: query.sql, params: query.params })
              return event ? [event] : []
            },
          }),
        }),
      }),
    }),
    update: () => ({
      set: (values: unknown) => ({
        where: async (condition: SQL) => {
          const query = new PgDialect().sqlToQuery(condition)
          updates.push({ set: values, where: query.sql, params: query.params })
        },
      }),
    }),
  }
  return { db: db as unknown as Database, updates, reads }
}

describe('notePushed (#2041)', () => {
  it("adds the commits to the task's newest push event, keeping every key it had", async () => {
    const { db, updates, reads } = databaseWithPush({
      id: 41,
      detail: { branch: 'factory/7', builder: true, rework: true, attempt: 2 },
    })

    await notePushed(db, 7, { from: 'aaa', sha: 'bbb' })

    expect(reads[0]!.params).toEqual([7, 'push'])
    expect(updates).toEqual([
      {
        set: {
          detail: {
            branch: 'factory/7',
            builder: true,
            rework: true,
            attempt: 2,
            from: 'aaa',
            sha: 'bbb',
          },
        },
        where: expect.stringMatching(/"id" = \$1/),
        params: [41],
      },
    ])
  })

  it('writes a push event that recorded no detail', async () => {
    const { db, updates } = databaseWithPush({ id: 3, detail: null })
    await notePushed(db, 7, { from: 'aaa', sha: 'bbb' })
    expect(updates.map((u) => u.set)).toEqual([{ detail: { from: 'aaa', sha: 'bbb' } }])
  })

  it('writes nothing when the task has no push event', async () => {
    const { db, updates } = databaseWithPush(undefined)
    await notePushed(db, 7, { from: 'aaa', sha: 'bbb' })
    expect(updates).toEqual([])
  })
})
