import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { getPool, readDatabaseUrl } from '../db'
import { checkDatabase, postgres } from './check-database'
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

beforeEach(() => {
  expect(
    postgres.localTools(),
    'Install PostgreSQL 17 server binaries for integration tests',
  ).toBeDefined()
})

// Creating a database copies template1 and syncs it to disk, and dropping one can wait on a
// backend that is still closing. On a busy runner that passed the integration project's default
// hook timeout of 10 s now and then (#1711), so these two hooks get a limit sized to that work.
const DATABASE_HOOK_MS = 60_000

let setup: Promise<void> | undefined

beforeAll(async () => {
  setup = (async () => {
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
  })()
  await setup
}, DATABASE_HOOK_MS)

afterAll(async () => {
  // Vitest can start afterAll while a timed-out beforeAll is still running. Let the setup settle
  // so teardown also covers a late CREATE DATABASE and never ends a client in use.
  await setup?.catch(() => {})
  rmSync(folder, { recursive: true, force: true })
  await source.end()
  try {
    // `with (force)`: the source client has just ended, and a plain DROP waits up to 5 s for its
    // backend to exit.
    if (created) await admin.query(`drop database ${name} with (force)`)
  } finally {
    await admin.end()
  }
}, DATABASE_HOOK_MS)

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
  const db = await checkDatabase(env, postgres, folder)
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
      expect(existsSync(dirname(db.storage.servers!.primary.host))).toBe(false)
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
  const sql = vi.spyOn(postgres, 'sql')
  try {
    await expect(evaluate('select 1 / 0', run)).rejects.toMatchObject({
      message: expect.stringContaining('division by zero'),
      cause: { code: '22012', message: 'division by zero' },
    })
    expect(existsSync(dirname(sql.mock.calls[0][0].host))).toBe(false)
  } finally {
    sql.mockRestore()
  }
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
  const sql = vi.spyOn(postgres, 'sql')
  const queries = vi.spyOn(pg.Client.prototype, 'query')
  try {
    await expect(checkDatabase(env, postgres, folder, 450)).rejects.toThrow(/migration timed out/i)
    expect(existsSync(dirname(sql.mock.calls[0][0].host))).toBe(false)
    const create = queries.mock.calls.find(([sql]) =>
      String(sql).startsWith('create database evals_'),
    )
    expect(create).toBeDefined()
    const scratch = String(create![0]).split(' ')[2]
    expect(
      queries.mock.calls.some(([sql]) => sql === `drop database ${scratch} with (force)`),
    ).toBe(true)
    const dropped = await admin.query('select 1 from pg_database where datname = $1', [scratch])
    expect(dropped.rowCount).toBe(0)
  } finally {
    sql.mockRestore()
    queries.mockRestore()
  }
  expect(await sourceState()).toEqual(original)
})

it('runs migrations in a separate cluster as an unprivileged role', async () => {
  writeFileSync(
    join(folder, 'candidate.sql'),
    `create table migration_identity as select current_user as role_name,
      rolsuper or rolcreaterole or rolcreatedb as privileged,
      exists(select from pg_database where datname = '${name}') as sees_source
      from pg_roles where rolname = current_user`,
  )
  const db = await checkDatabase(env, postgres, folder)
  const client = new pg.Client({
    ...db.storage.servers!.primary,
    database: db.storage.databases!.main.database,
  })
  try {
    await client.connect()
    const {
      rows: [network],
    } = await client.query(`
      select current_setting('listen_addresses') as addresses,
        inet_server_addr() as address`)
    expect(network).toEqual({ addresses: '', address: null })
    expect(statSync(join(db.storage.servers!.primary.host, '.s.PGSQL.5432')).isSocket()).toBe(true)
    const { rows } = await client.query('select * from migration_identity')
    expect(rows).toEqual([{ role_name: 'candidate', privileged: false, sees_source: false }])
  } finally {
    try {
      await client.end()
    } finally {
      await db.dispose()
    }
  }
  expect(await sourceState()).toEqual(original)
})
