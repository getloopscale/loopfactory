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

async function connected(url: URL, work: (client: pg.Client) => Promise<void>) {
  // Use the same server and database fields as the suite, even when the URL
  // has query parameters that node-postgres would interpret as overrides.
  const storage = storageFromUrl(url.href)
  const client = new pg.Client({
    ...storage.servers!.primary,
    database: storage.databases!.main.database,
    connectionTimeoutMillis: 30_000,
  })
  await client.connect()
  try {
    await work(client)
  } finally {
    await client.end()
  }
}

const postgres = {
  sql: (url: URL, statement: string) =>
    connected(url, async (client) => {
      await client.query(statement)
    }),
  transfer,
  migrate: (url: URL, migrationsFolder: string) =>
    connected(url, async (client) => {
      const { rows } = await client.query('select current_database() as name')
      if (rows[0].name !== url.pathname.slice(1)) throw new Error('Wrong evaluation database')
      try {
        await migrate(drizzle(client), { migrationsFolder })
      } catch (error) {
        if (error instanceof DrizzleQueryError && error.cause instanceof Error) {
          throw new Error(`Evaluation migration failed: ${error.cause.message}\n${error.message}`, {
            cause: error.cause,
          })
        }
        throw error
      }
    }),
}

/** Only a code candidate needs its own schema. A panel revision measures the
 * deployed code and must leave its fingerprint on the pending revision. */
export async function checkDatabase(
  env: NodeJS.ProcessEnv,
  io = postgres,
  migrationsFolder = 'drizzle',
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
  const dispose = () => io.sql(source, `drop database ${name} with (force)`)
  // Never drop a database if creation failed, even on a name collision.
  await io.sql(source, `create database ${name}`)
  try {
    const dir = mkdtempSync(join(tmpdir(), 'evals-'))
    try {
      const file = join(dir, 'source.dump')
      io.transfer('pg_dump', source, file)
      io.transfer('pg_restore', scratch, file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    await io.migrate(scratch, migrationsFolder)
    return { storage: storageFromUrl(scratch.href, lease), dispose }
  } catch (error) {
    await dispose().catch(() => console.warn(`Could not remove evaluation database ${name}`))
    throw error
  }
}
