import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import { getPool, readDatabaseUrl } from '../db'
import { checkDatabase } from './check-database'
import { checkWithRecord } from './suite'

const admin = new pg.Client({ connectionString: readDatabaseUrl() })
const name = 'source_' + randomUUID().replaceAll('-', '') + '_test'
const url = new URL('/' + name, readDatabaseUrl())
const source = new pg.Client({ connectionString: url.href })
const folder = mkdtempSync(join(tmpdir(), 'check-migrations-'))
const env = { DATABASE_URL: url.href, EVALS_MODE: 'check' }
let created = false

function journal(...tags: string[]) {
  const entries = tags.map((tag, idx) => ({ idx, when: idx + 1, tag, breakpoints: true }))
  writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ entries }))
}

beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database ${name}`)
  created = true
  await source.connect()
  mkdirSync(join(folder, 'meta'))
  journal('base')
  writeFileSync(join(folder, 'base.sql'), 'create table settings (value text)')
  await migrate(drizzle(source), { migrationsFolder: folder })
  await source.query("insert into settings values ('original')")
  journal('base', 'candidate')
})

afterAll(async () => {
  rmSync(folder, { recursive: true, force: true })
  await source.end()
  try {
    if (created) await admin.query(`drop database ${name}`)
  } finally {
    await admin.end()
  }
})

async function sourceState() {
  return (
    await source.query(`select to_regclass('candidate_settings') as added,
    (select count(*)::int from drizzle.__drizzle_migrations) as migrations,
    (select array_agg(value) from settings) as settings`)
  ).rows[0]
}

const original = { added: null, migrations: 1, settings: ['original'] }
const result = {
  id: 'one',
  passed: true,
  reason: 'ok',
  costUsd: 1,
  durationMs: 1,
  attempts: 1,
  reviewRounds: 1,
}

async function evaluate(
  sql: string,
  runQuick: () => Promise<{ results: (typeof result)[]; skipped: string[] }>,
) {
  writeFileSync(join(folder, 'candidate.sql'), sql)
  const db = await checkDatabase(env, undefined, folder)
  try {
    getStorageManager().configure(db.storage)
    return await checkWithRecord(Date.now(), {
      baseline: { commit: 'base', ranAt: '', setup: { setting: 'original' }, results: [result] },
      changedPaths: ['src/server/agents/chat.ts'],
      quickIds: ['one'],
      quickCases: 1,
      judgeCases: 1,
      readSetup: async () => {
        const { rows } = await getPool().query('select value from candidate_settings')
        return { setting: rows[0].value }
      },
      runQuick,
      runJudge: async () => [],
      fingerprint: (setup) => setup.setting,
      find: () => undefined,
      record: () => {},
      commit: () => 'head',
    })
  } finally {
    try {
      await getStorageManager().dispose()
    } finally {
      await db.dispose()
    }
    const dropped = await admin.query('select 1 from pg_database where datname = $1', [
      db.storage.databases!.main.database,
    ])
    expect(dropped.rowCount).toBe(0)
  }
}

it('migrates a copy before reading candidate configuration and comparing cases', async () => {
  const run = vi.fn(async () => {
    await getPool().query("update settings set value = 'changed'")
    return { results: [result], skipped: [] }
  })
  expect(await sourceState()).toEqual(original)
  const checked = await evaluate('create table candidate_settings as select * from settings', run)
  expect(run).toHaveBeenCalledOnce()
  expect(checked).toMatchObject({ ran: true, ok: true, recorded: true })
  expect(await sourceState()).toEqual(original)
})

it('reports the migration error without starting a case', async () => {
  const run = vi.fn(async () => ({ results: [result], skipped: [] }))
  await expect(evaluate('select 1 / 0', run)).rejects.toMatchObject({
    message: expect.stringContaining('division by zero'),
    cause: { code: '22012', message: 'division by zero' },
  })
  expect(run).not.toHaveBeenCalled()
  expect(await sourceState()).toEqual(original)
})

it('bounds the whole migration and removes its database before returning the timeout', async () => {
  writeFileSync(
    join(folder, 'candidate.sql'),
    // The first two statements exceed the budget together. If cancellation
    // only checks elapsed time after migration, the third outlives the test.
    ['select pg_sleep(0.3)', 'select pg_sleep(0.3)', 'select pg_sleep(10)'].join(
      ';--> statement-breakpoint\n',
    ),
  )
  const queries = vi.spyOn(pg.Client.prototype, 'query')
  try {
    await expect(checkDatabase(env, undefined, folder, 450)).rejects.toThrow(/migration timed out/i)
    const create = queries.mock.calls.find(([sql]) =>
      String(sql).startsWith('create database evals_'),
    )
    expect(create).toBeDefined()
    const scratch = String(create![0]).split(' ')[2]
    const dropped = await admin.query('select 1 from pg_database where datname = $1', [scratch])
    expect(dropped.rowCount).toBe(0)
  } finally {
    queries.mockRestore()
  }
  expect(await sourceState()).toEqual(original)
})
