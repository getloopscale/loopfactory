import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

import { DrizzleQueryError } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'

import { readDatabaseUrl, readLeaseUrl, storageFromUrl } from '../db/config'

const MIGRATION_MS = 120_000
class CleanupError extends AggregateError {}

const IMAGE = 'postgres:17-alpine'
type Connection = { host: string; port: number; user: string; password: string; database: string }

function dockerCommand(args: string[]) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  }).trim()
}

// The private socket is the only route into the instance. Neither the dump,
// the factory's credentials nor its network are available inside the server.
export function isolatedPostgres(socket: string, docker = dockerCommand) {
  const id = docker([
    'create',
    '--network=none',
    '--user=postgres',
    '--mount',
    `type=bind,src=${socket},dst=/socket`,
    '--entrypoint=sleep',
    IMAGE,
    '2147483647',
  ])
  const stop = () => {
    const remove = () => docker(['rm', '-fv', id])
    try {
      remove()
    } catch {
      remove()
    }
  }
  try {
    docker(['start', id])
    docker([
      'exec',
      id,
      'initdb',
      '-U',
      'postgres',
      '-D',
      '/tmp/data',
      '--auth-host=reject',
      '--auth-local=trust',
    ])
    docker([
      'exec',
      id,
      'pg_ctl',
      '-D',
      '/tmp/data',
      '-l',
      '/tmp/server.log',
      '-w',
      '-o',
      '-c listen_addresses= -k /socket',
      'start',
    ])
    return stop
  } catch (error) {
    try {
      stop()
    } catch (cleanup) {
      throw new CleanupError(
        [error, cleanup],
        `${String(error)}. Could not remove ${id}: ${String(cleanup)}`,
        { cause: error },
      )
    }
    throw error
  }
}

function localTools() {
  const dirs = [
    '/usr/lib/postgresql/17/bin',
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
  ]
  function find(tool: string) {
    for (const dir of dirs) {
      const path = resolve(dir, tool)
      try {
        accessSync(path, constants.X_OK)
        return path
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  const initdb = find('initdb')
  const pg_ctl = find('pg_ctl')
  if (!initdb && !pg_ctl) return undefined
  const pg_dump = find('pg_dump')
  const pg_restore = find('pg_restore')
  if (!initdb || !pg_ctl || !pg_dump || !pg_restore)
    throw new Error('Local evaluation requires initdb, pg_ctl, pg_dump and pg_restore')
  return { initdb, pg_ctl, pg_dump, pg_restore }
}

type Tools = NonNullable<ReturnType<typeof localTools>>

function localCommand(tool: string, args: string[]) {
  // The temporary server must not inherit the factory's credentials.
  return execFileSync(tool, args, {
    env: { PATH: process.env.PATH, LANG: process.env.LANG },
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  }).trim()
}

function localPostgres(tools: Tools, dir: string, socket: string, sourceMajor: number) {
  const version = localCommand(tools.initdb, ['--version'])
  const major = version.match(/PostgreSQL\) (\d+)/)?.[1]
  if (Number(major) !== sourceMajor)
    throw new Error(`Local ${version} does not match source PostgreSQL ${sourceMajor}`)

  const data = join(dir, 'data')
  localCommand(tools.initdb, [
    '-U',
    'postgres',
    '-D',
    data,
    '--encoding=UTF8',
    '--auth-host=reject',
    '--auth-local=trust',
    '-c',
    'listen_addresses=',
    '-c',
    `unix_socket_directories=${socket}`,
  ])
  const stop = () => {
    localCommand(tools.pg_ctl, ['-D', data, '-m', 'immediate', '-w', 'stop'])
  }
  try {
    localCommand(tools.pg_ctl, ['-D', data, '-l', join(dir, 'server.log'), '-w', 'start'])
    return stop
  } catch (error) {
    try {
      if (existsSync(join(data, 'postmaster.pid'))) stop()
    } catch (cleanup) {
      throw new CleanupError(
        [error, cleanup],
        `${String(error)}. Could not stop ${data}: ${String(cleanup)}`,
        { cause: error },
      )
    }
    throw error
  }
}

function transfer(tool: 'pg_dump' | 'pg_restore', db: Connection, file: string, tools?: Tools) {
  const dumping = tool === 'pg_dump'
  const args = dumping ? ['-Fc'] : ['--no-owner', '--no-acl', '--exit-on-error', '-d', db.database]
  const connection = {
    PGHOST: db.host,
    PGPORT: String(db.port),
    PGUSER: db.user,
    PGPASSWORD: db.password,
    PGDATABASE: db.database,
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
    let result = run(tools?.[tool] ?? tool, args)
    if (!tools && (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      result = run('docker', [
        'run',
        '--rm',
        '-i',
        ...(dumping
          ? ['--network', 'host']
          : ['--network=none', '--mount', `type=bind,src=${db.host},dst=${db.host}`]),
        ...Object.keys(connection).flatMap((key) => ['-e', key]),
        IMAGE,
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

async function connected<T>(
  db: Connection,
  work: (client: pg.Client) => Promise<T>,
  signal?: AbortSignal,
) {
  const client = new pg.Client({
    ...db,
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
    return await work(client)
  } finally {
    signal?.removeEventListener('abort', stop)
    await (closing ?? client.end())
  }
}

export const postgres = {
  localTools,
  sourceMajor: (db: Connection) =>
    connected(db, async (client) => {
      const { rows } = await client.query('show server_version_num')
      return Math.floor(Number(rows[0].server_version_num) / 10000)
    }),
  start: isolatedPostgres,
  sql: (db: Connection, statement: string) =>
    connected(db, async (client) => {
      await client.query(statement)
    }),
  transfer,
  migrate: (db: Connection, migrationsFolder: string, signal: AbortSignal) =>
    connected(
      db,
      async (client) => {
        const { rows } = await client.query('select current_database() as name')
        if (rows[0].name !== db.database) throw new Error('Wrong evaluation database')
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
  const config = storageFromUrl(source.href)
  const origin = {
    ...config.servers!.primary,
    port: config.servers!.primary.port ?? 5432,
    database: config.databases!.main.database,
  }
  const dir = mkdtempSync(resolve(tmpdir(), 'evals-'))
  const host = join(dir, 'socket')
  const admin = { host, port: 5432, user: 'postgres', password: randomUUID(), database: 'postgres' }
  const server = { host, port: 5432, user: 'candidate', password: randomUUID() }
  const scratch = { ...server, database: name }
  let stop: (() => void) | undefined
  let created = false
  const drop = () => io.sql(admin, `drop database ${name} with (force)`)
  const dispose = async () => {
    try {
      if (created) await drop().catch(drop)
    } finally {
      try {
        stop?.()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
  try {
    mkdirSync(host)
    const tools = io.localTools()
    if (tools) {
      const major = await io.sourceMajor(origin)
      signal.throwIfAborted()
      stop = localPostgres(tools, dir, host, major)
    } else {
      // The parent is mode 0700. Allow the container's postgres uid to create its socket.
      chmodSync(host, 0o777)
      stop = io.start(host)
    }
    await io.sql(admin, 'create role candidate login')
    signal.throwIfAborted()
    await io.sql(admin, `create database ${name} owner candidate`)
    created = true
    signal.throwIfAborted()
    const file = join(dir, 'source.dump')
    try {
      io.transfer('pg_dump', origin, file, tools)
      io.transfer('pg_restore', scratch, file, tools)
    } finally {
      rmSync(file, { force: true })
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
    const storage = storageFromUrl(`postgres://candidate@localhost/${name}`, lease)
    storage.servers!.primary = server
    return { storage, dispose }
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
