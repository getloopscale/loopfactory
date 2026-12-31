import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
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

const toolNames = ['initdb', 'pg_ctl', 'pg_dump', 'pg_restore'] as const
type Tools = Record<(typeof toolNames)[number], string>

function localTools() {
  const dirs = new Set([
    '/usr/lib/postgresql/17/bin',
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
  ])
  function executable(path: string) {
    try {
      accessSync(path, constants.X_OK)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return false
      throw error
    }
  }
  const candidates = [...dirs].map((dir) => {
    const tools: Partial<Tools> = {}
    for (const name of toolNames) {
      const path = resolve(dir, name)
      if (executable(path)) tools[name] = path
    }
    return tools
  })
  return candidates.some(({ initdb, pg_ctl }) => initdb || pg_ctl) ? candidates : undefined
}

function compatibleTools(candidates: Partial<Tools>[], sourceMajor: number): Tools {
  // Prefer a complete installation over wrappers or individual tools earlier on PATH.
  const byMajor = new Map<number, Partial<Tools>>()
  let firstInitdb: string | undefined
  const failures: unknown[] = []
  for (const candidate of candidates) {
    const installation: Partial<Tools> = {}
    for (const name of toolNames) {
      const path = candidate[name]
      if (!path) continue
      let version: string
      try {
        version = localCommand(path, ['--version'])
      } catch (error) {
        failures.push(error)
        continue
      }
      const major = Number(version.match(/PostgreSQL\) (\d+)/)?.[1])
      if (!major) {
        failures.push(new Error(`Cannot determine PostgreSQL version of ${path}: ${version}`))
        continue
      }
      if (name === 'initdb') firstInitdb ??= version
      const tools = byMajor.get(major) ?? {}
      tools[name] ??= path
      byMajor.set(major, tools)
      if (major === 17) installation[name] = path
    }
    const { initdb, pg_ctl, pg_dump, pg_restore } = installation
    if (sourceMajor === 17 && initdb && pg_ctl && pg_dump && pg_restore)
      return { initdb, pg_ctl, pg_dump, pg_restore }
  }

  const { initdb, pg_ctl } = byMajor.get(17) ?? {}
  if (firstInitdb && (!initdb || sourceMajor !== 17))
    throw new Error(
      `Local ${initdb ? 'initdb (PostgreSQL) 17' : firstInitdb}, source PostgreSQL ${sourceMajor}. Both must be PostgreSQL 17`,
    )

  // Split installations can use a matching pair of newer dump and restore clients.
  if (initdb && pg_ctl) {
    for (const major of [...byMajor.keys()].sort((a, b) => a - b)) {
      const { pg_dump, pg_restore } = byMajor.get(major)!
      if (major >= 17 && pg_dump && pg_restore) return { initdb, pg_ctl, pg_dump, pg_restore }
    }
  }
  throw new Error(
    'Local evaluation requires PostgreSQL 17 initdb, pg_ctl, pg_dump and pg_restore',
    { cause: failures[0] },
  )
}

function localCommand(tool: string, args: string[]) {
  // The temporary server must not inherit the factory's credentials.
  return execFileSync(tool, args, {
    env: { PATH: process.env.PATH, LANG: process.env.LANG },
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  }).trim()
}

function localPostgres(tools: Tools, dir: string, socket: string) {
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

/** The file in an evaluation copy that names the process owning it. */
export const OWNER_FILE = 'owner.pid'

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Whether the server of a data directory is gone although its pid file may remain: a reboot or an OOM kill takes the
 * server down too and leaves postmaster.pid behind, and pg_ctl cannot stop it. The file's first line is the
 * postmaster's pid. A file that has vanished meanwhile means the server shut down; one that names no pid proves nothing.
 */
function serverGone(pidFile: string) {
  let first: string
  try {
    first = readFileSync(pidFile, 'utf8').split('\n', 1)[0].trim()
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
  const pid = Number(first)
  return Number.isInteger(pid) && pid > 0 && !alive(pid)
}

/**
 * A killed evals:check never runs its dispose(), and pg_ctl has already daemonized its server (#1740). Stop and remove
 * every evals-* copy under `root` whose owner process is gone. A copy whose owner is alive belongs to a parallel run and
 * is never touched; a copy without an owner file predates the owner file and is only named in the log. Clean-up never
 * fails the check.
 */
function reapStaleCopies(root: string, pgCtl: string | undefined) {
  let entries: string[]
  try {
    entries = readdirSync(root).filter((entry) => entry.startsWith('evals-'))
  } catch (error) {
    console.warn(`evals: could not list ${root} for stale copies: ${String(error)}`)
    return
  }
  // The tmpdir is world-writable. Only a real directory of this user that nobody else can write to is a copy of
  // a run, with contents only this user put there; anything else could point the reaper at what it must not touch.
  const uid = process.getuid?.()
  if (uid === undefined) return
  for (const entry of entries) {
    const dir = join(root, entry)
    try {
      const stat = lstatSync(dir)
      if (stat.uid !== uid) continue
      if (!stat.isDirectory() || (stat.mode & 0o022) !== 0) {
        console.warn(`evals: leaving ${dir} in place, it is not a private directory`)
        continue
      }
      const ownerFile = join(dir, OWNER_FILE)
      const ownerStat = lstatSync(ownerFile, { throwIfNoEntry: false })
      if (!ownerStat) {
        console.warn(`evals: leaving ${dir} in place, it names no owner process`)
        continue
      }
      if (!ownerStat.isFile()) {
        console.warn(`evals: leaving ${dir} in place, its owner file is not a regular file`)
        continue
      }
      const owner = readFileSync(ownerFile, 'utf8').trim()
      const pid = Number(owner)
      if (!Number.isInteger(pid) || pid <= 0) {
        console.warn(`evals: leaving ${dir} in place, its owner file is unreadable`)
        continue
      }
      if (alive(pid)) continue
      const data = join(dir, 'data')
      const dataStat = lstatSync(data, { throwIfNoEntry: false })
      if (dataStat && !dataStat.isDirectory()) {
        console.warn(`evals: leaving ${dir} in place, its data is not a directory`)
        continue
      }
      const pidFile = join(data, 'postmaster.pid')
      if (dataStat && existsSync(pidFile)) {
        let failure = 'no local pg_ctl can stop it'
        let stopped = false
        if (pgCtl) {
          try {
            localCommand(pgCtl, ['-D', data, '-m', 'fast', '-w', 'stop'])
            stopped = true
          } catch (error) {
            failure = error instanceof Error ? error.message : String(error)
          }
        }
        if (!stopped && !serverGone(pidFile)) {
          console.warn(`evals: leaving ${dir} in place, its server may still run: ${failure}`)
          continue
        }
      }
      rmSync(dir, { recursive: true, force: true })
      console.warn(`evals: removed the copy ${dir} of dead process ${pid}`)
    } catch (error) {
      console.warn(`evals: could not remove the stale copy ${dir}: ${String(error)}`)
    }
  }
}

/**
 * How long pg_dump or pg_restore may take over a source of this size: five minutes, or the time at 2 MB/s when that
 * is longer. A fixed five minutes timed out on every evals:check once production's database reached 2.2 GB.
 */
export function transferTimeoutMs(sourceBytes: number): number {
  return Math.max(5 * 60_000, Math.ceil(sourceBytes / 2_000_000) * 1000)
}

/** Time for the setup steps of a copy besides its transfers and migration: the scratch server, its role and database. */
export const SETUP_MARGIN_MS = 5 * 60_000

/**
 * How long the setup of an evaluation copy may take over a source of this size: pg_dump and pg_restore, one after the
 * other, the migration, and a margin for starting the scratch server. A fixed 15 minutes ended every evals:check once
 * production's database reached 2.9 GB, since each transfer alone was allowed 24 minutes (#2000).
 */
export function setupTimeoutMs(sourceBytes: number, migrationMs = MIGRATION_MS): number {
  return 2 * transferTimeoutMs(sourceBytes) + migrationMs + SETUP_MARGIN_MS
}

/**
 * Tables whose data no evaluation reads: their schema is copied, their rows are not. `release_check_shot` holds the
 * screenshots of release check rounds, 937 MB of production's 2.9 GB on 2026-12-31.
 */
export const UNREAD_TABLE_DATA = ['public.release_check_shot'] as const

function transfer(
  tool: 'pg_dump' | 'pg_restore',
  db: Connection,
  file: string,
  tools?: Tools,
  timeoutMs = transferTimeoutMs(0),
) {
  const dumping = tool === 'pg_dump'
  const args = dumping
    ? ['-Fc', ...UNREAD_TABLE_DATA.map((table) => `--exclude-table-data=${table}`)]
    : ['--no-owner', '--no-acl', '--exit-on-error', '-d', db.database]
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
        timeout: timeoutMs,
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
  sourceBytes: (db: Connection) =>
    connected(db, async (client) => {
      const { rows } = await client.query('select pg_database_size(current_database()) as bytes')
      return Number(rows[0].bytes)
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

/** Whether this evaluation reads a copy of the database: a check of a code candidate, not of a panel revision. */
function copiesDatabase(env: NodeJS.ProcessEnv) {
  return env.EVALS_MODE === 'check' && env.EVALS_REVISION === undefined
}

/** The database a copy is made from. */
function sourceConnection(source: URL): Connection {
  if (!source.hostname || !source.pathname.slice(1))
    throw new Error('An evaluation copy needs an explicit database host and name')
  const config = storageFromUrl(source.href)
  return {
    ...config.servers!.primary,
    port: config.servers!.primary.port ?? 5432,
    database: config.databases!.main.database,
  }
}

/**
 * The time the suite's beforeAll must allow for `startCheckDatabase`. A copy is given setupTimeoutMs of the source's
 * size, so the hook never ends before the transfers it starts may; an evaluation without a copy reads the database in
 * place and is given that of an empty source, without connecting.
 */
export async function checkSetupTimeoutMs(env: NodeJS.ProcessEnv, io = postgres) {
  if (!copiesDatabase(env)) return setupTimeoutMs(0)
  return setupTimeoutMs(await io.sourceBytes(sourceConnection(new URL(readDatabaseUrl(env)))))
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
  if (!copiesDatabase(env))
    return { storage: storageFromUrl(source.href, lease), dispose: async () => {} }

  const origin = sourceConnection(source)
  const name = 'evals_' + randomUUID().replaceAll('-', '')
  const root = tmpdir()
  const dir = mkdtempSync(resolve(root, 'evals-'))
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
    writeFileSync(join(dir, OWNER_FILE), String(process.pid))
    mkdirSync(host)
    const candidates = io.localTools()
    let tools: Tools | undefined
    if (candidates) {
      const major = await io.sourceMajor(origin)
      signal.throwIfAborted()
      tools = compatibleTools(candidates, major)
      reapStaleCopies(root, tools.pg_ctl)
      stop = localPostgres(tools, dir, host)
    } else {
      // The parent is mode 0700. Allow the container's postgres uid to create its socket.
      chmodSync(host, 0o777)
      reapStaleCopies(root, undefined)
      stop = io.start(host)
    }
    await io.sql(admin, 'create role candidate login')
    signal.throwIfAborted()
    await io.sql(admin, `create database ${name} owner candidate`)
    created = true
    signal.throwIfAborted()
    const file = join(dir, 'source.dump')
    try {
      const timeoutMs = transferTimeoutMs(await io.sourceBytes(origin))
      signal.throwIfAborted()
      io.transfer('pg_dump', origin, file, tools, timeoutMs)
      io.transfer('pg_restore', scratch, file, tools, timeoutMs)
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
/**
 * Starts the database of an evaluation. A check reads a copy, so its sandbox leases must go to the database the
 * running factory's supervisor reads, named by `FACTORY_LEASE_DATABASE_URL`: a lease in the copy is one the
 * supervisor never finds, and it reaps those sandboxes mid-case. A check without it is refused before anything
 * starts.
 */
export function startCheckDatabase(env: NodeJS.ProcessEnv, io = postgres) {
  if (copiesDatabase(env) && !readLeaseUrl(env)) {
    throw new Error(
      'evals:check reads a copy of the database, so set FACTORY_LEASE_DATABASE_URL to the database the running ' +
        "factory's supervisor reads (its DATABASE_URL); without it the supervisor reaps the check's sandboxes",
    )
  }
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
