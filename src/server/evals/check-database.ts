import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DrizzleQueryError } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'

import { readDatabaseUrl, readLeaseUrl, storageFromUrl } from '../db/config'

const MIGRATION_MS = 120_000
class CleanupError extends AggregateError {}

// Keep the dump off the command line and out of memory. On the factory host the
// Postgres tools may only be available in the image used by compose.yaml.
function transfer(tool: 'pg_dump' | 'pg_restore', url: URL, file: string) {
  const dumping = tool === 'pg_dump'
  const args = dumping ? ['-Fc'] : ['--no-owner', '--exit-on-error', '-d', url.pathname.slice(1)]
  const connection = {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
  }
  const fd = openSync(file, dumping ? 'wx' : 'r', 0o600)
  try {
    const run = (command: string, argv: string[]) =>
      spawnSync(command, argv, {
        env: { ...process.env, PGHOSTADDR: undefined, PGSERVICE: undefined, ...connection },
        stdio: dumping ? ['ignore', fd, 'pipe'] : [fd, 'ignore', 'pipe'],
        timeout: 5 * 60_000,
        killSignal: 'SIGKILL',
      })
    let result = run(tool, args)
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      result = run('docker', [
        'run',
        '--rm',
        '-i',
        '--network',
        'host',
        ...Object.keys(connection).flatMap((key) => ['-e', key]),
        'postgres:17-alpine',
        tool,
        ...args,
      ])
    }
    if (result.error) throw result.error
    if (result.status !== 0)
      throw new Error(
        `${tool} failed: ${String(result.stderr).trim() || result.signal || result.status}`,
      )
  } finally {
    closeSync(fd)
  }
}

async function connected(
  url: URL,
  work: (client: pg.Client) => Promise<void>,
  signal?: AbortSignal,
) {
  // Use the same server and database fields as the suite, even when the URL
  // has query parameters that node-postgres would interpret as overrides.
  const storage = storageFromUrl(url.href)
  const client = new pg.Client({
    ...storage.servers!.primary,
    database: storage.databases!.main.database,
    connectionTimeoutMillis: 30_000,
    statement_timeout: signal ? MIGRATION_MS : 30_000,
    query_timeout: signal ? MIGRATION_MS + 5000 : 35_000,
  })
  await client.connect()
  // Ending a busy pg client disconnects the active query. Wait for it to
  // settle before DROP WITH FORCE terminates any remaining server work.
  let closing: Promise<void> | undefined
  const stop = () => {
    closing ??= client.end()
  }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    signal?.throwIfAborted()
    await work(client)
  } finally {
    signal?.removeEventListener('abort', stop)
    await (closing ?? client.end())
  }
}

const postgres = {
  sql: (url: URL, statement: string) =>
    connected(url, async (client) => {
      await client.query(statement)
    }),
  transfer,
  migrate: (url: URL, migrationsFolder: string, signal: AbortSignal) =>
    connected(
      url,
      async (client) => {
        const { rows } = await client.query('select current_database() as name')
        if (rows[0].name !== url.pathname.slice(1)) throw new Error('Wrong evaluation database')
        try {
          await migrate(drizzle(client), { migrationsFolder })
        } catch (error) {
          if (error instanceof DrizzleQueryError && error.cause instanceof Error) {
            throw new Error(
              `Evaluation migration failed: ${error.cause.message}\n${error.message}`,
              {
                cause: error.cause,
              },
            )
          }
          throw error
        }
      },
      signal,
    ),
}

/** Only a code candidate needs its own schema. A panel revision measures the
 * deployed code and must leave its fingerprint on the pending revision. */
export async function checkDatabase(
  env: NodeJS.ProcessEnv,
  io = postgres,
  migrationsFolder = 'drizzle',
  migrationMs = MIGRATION_MS,
  signal = new AbortController().signal,
) {
  const source = new URL(readDatabaseUrl(env))
  const lease = readLeaseUrl(env)
  if (env.EVALS_MODE !== 'check' || env.EVALS_REVISION !== undefined)
    return { storage: storageFromUrl(source.href, lease), dispose: async () => {} }

  if (!source.hostname || !source.pathname.slice(1))
    throw new Error('An evaluation copy needs an explicit database host and name')
  const name = 'evals_' + randomUUID().replaceAll('-', '')
  const scratch = new URL(source)
  scratch.pathname = '/' + name
  const drop = () => io.sql(source, `drop database ${name} with (force)`)
  const dispose = () => drop().catch(drop)
  // Never drop a database if creation failed, even on a name collision.
  await io.sql(source, `create database ${name}`)
  try {
    signal.throwIfAborted()
    const dir = mkdtempSync(join(tmpdir(), 'evals-'))
    try {
      const file = join(dir, 'source.dump')
      io.transfer('pg_dump', source, file)
      io.transfer('pg_restore', scratch, file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const deadline = AbortSignal.timeout(migrationMs)
    const migration = AbortSignal.any([signal, deadline])
    try {
      await io.migrate(scratch, migrationsFolder, migration)
      migration.throwIfAborted()
    } catch (error) {
      if (deadline.aborted) throw new Error('Evaluation migration timed out', { cause: error })
      throw error
    }
    return { storage: storageFromUrl(scratch.href, lease), dispose }
  } catch (error) {
    try {
      await dispose()
    } catch (cleanup) {
      throw new CleanupError(
        [error, cleanup],
        `${String(error)}. Could not remove evaluation database ${name}`,
        { cause: error },
      )
    }
    throw error
  }
}

/** Vitest can end beforeAll while preparation is still running. Keep ownership
 * of the pending result so teardown also covers a late CREATE or migration. */
export function startCheckDatabase(env: NodeJS.ProcessEnv, io = postgres) {
  const controller = new AbortController()
  const ready = checkDatabase(env, io, undefined, undefined, controller.signal)
  return {
    ready,
    async dispose() {
      controller.abort()
      // beforeAll owns preparation errors. A late cleanup failure must also
      // reach afterAll when Vitest has already timed out beforeAll.
      const database = await ready.catch((error: unknown) => {
        if (error instanceof CleanupError) throw error
        return undefined
      })
      await database?.dispose()
    },
  }
}
