import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import {
  checkDatabase,
  checkSetupTimeoutMs,
  setupTimeoutMs,
  startCheckDatabase,
  isolatedPostgres,
  OWNER_FILE,
  postgres,
  transferTimeoutMs,
} from './check-database'

const env = {
  DATABASE_URL: 'postgres://factory:p%40ss@localhost:54329/factory',
  EVALS_MODE: 'check',
}
/** A check as it is started: its sandbox leases go to a database the supervisor reads. */
const started = { ...env, FACTORY_LEASE_DATABASE_URL: 'postgres://u:p@other/leases' }

function fake() {
  const stop = vi.fn(() => {})
  return {
    stop,
    localTools: vi.fn<typeof postgres.localTools>(() => undefined),
    sourceMajor: vi.fn<typeof postgres.sourceMajor>(async () => 17),
    sourceBytes: vi.fn<typeof postgres.sourceBytes>(async () => 1_000_000),
    start: vi.fn((_socket: string) => stop),
    sql: vi.fn(async (_url: object, _statement: string) => {}),
    transfer: vi.fn((tool: string, _url: object, file: string, _tools?: unknown, _timeoutMs?: number) => {
      if (tool === 'pg_dump') writeFileSync(file, 'dump')
      else expect(existsSync(file)).toBe(true)
    }),
    migrate: vi.fn(async (_url: object, _folder: string) => {}),
  }
}

it.each([
  { EVALS_MODE: 'cases' },
  { EVALS_MODE: 'run' },
  { EVALS_MODE: 'check', EVALS_REVISION: '42' },
])('leaves the database in place for %o', async (options) => {
  const io = fake()
  const db = await checkDatabase({ ...env, ...options }, io)
  expect(db.storage.databases!.main.database).toBe('factory')
  await db.dispose()
  expect(io.start).not.toHaveBeenCalled()
  expect(io.sql).not.toHaveBeenCalled()
  expect(io.transfer).not.toHaveBeenCalled()
  expect(io.migrate).not.toHaveBeenCalled()
})

it('refuses to start a check whose sandbox leases would go to the copy, naming the variable', () => {
  // The supervisor of the running factory reaps a sandbox whose lease it cannot find in the database it reads; a
  // lease written to the copy is one it never sees, so a check run by hand on the production host lost its cases.
  const io = fake()
  expect(() => startCheckDatabase({ ...env }, io)).toThrow('FACTORY_LEASE_DATABASE_URL')
  expect(io.start).not.toHaveBeenCalled()
  expect(io.transfer).not.toHaveBeenCalled()
})

it('starts a check whose sandbox leases go to a named database', async () => {
  const io = fake()
  const check = startCheckDatabase(started, io)
  expect((await check.ready).storage.databases!.lease.database).toBe('leases')
  await check.dispose()
})

it('restores and migrates a distinct copy per check and preserves explicit lease routing', async () => {
  const io = fake()
  const options = { ...env, FACTORY_LEASE_DATABASE_URL: 'postgres://u:p@other/leases' }
  const [a, b] = await Promise.all([checkDatabase(options, io), checkDatabase(options, io)])
  const names = [a, b].map((db) => db.storage.databases!.main.database)
  expect(new Set(names).size).toBe(2)
  for (const [i, name] of names.entries()) {
    expect(name).toMatch(/^evals_[a-f0-9]{32}$/)
    const host = io.start.mock.calls[i][0]
    const target = { ...[a, b][i].storage.servers!.primary, database: name }
    expect(target).toMatchObject({ host, user: 'candidate' })
    expect(io.sql).toHaveBeenNthCalledWith(
      i + 3,
      expect.objectContaining({ host, user: 'postgres', database: 'postgres' }),
      'create database ' + name + ' owner candidate',
    )
    const file = io.transfer.mock.calls[i * 2][2]
    expect(io.transfer).toHaveBeenNthCalledWith(
      i * 2 + 1,
      'pg_dump',
      { host: 'localhost', port: 54329, user: 'factory', password: 'p@ss', database: 'factory' },
      file,
      undefined,
      transferTimeoutMs(1_000_000),
    )
    expect(io.transfer).toHaveBeenNthCalledWith(
      i * 2 + 2,
      'pg_restore',
      target,
      file,
      undefined,
      transferTimeoutMs(1_000_000),
    )
    expect(existsSync(file)).toBe(false)
    expect(io.migrate).toHaveBeenNthCalledWith(i + 1, target, 'drizzle', expect.any(AbortSignal))
    expect(io.migrate.mock.invocationCallOrder[i]).toBeGreaterThan(
      io.transfer.mock.invocationCallOrder[i * 2 + 1],
    )
  }
  expect(a.storage.databases!.lease.database).toBe('leases')
  expect(a.storage.servers!.primary.host).not.toBe(b.storage.servers!.primary.host)
  await a.dispose()
  await b.dispose()
  expect(io.stop).toHaveBeenCalledTimes(2)
  for (const [socket] of io.start.mock.calls) expect(existsSync(socket)).toBe(false)
  expect(io.sql.mock.calls.slice(4).map(([, sql]) => sql)).toEqual(
    names.map((name) => `drop database ${name} with (force)`),
  )
})

it('refuses to dump an implicit database', async () => {
  const io = fake()
  await expect(
    checkDatabase({ ...env, DATABASE_URL: 'postgres://factory@localhost/' }, io),
  ).rejects.toThrow('explicit database')
  expect(io.start).not.toHaveBeenCalled()
  expect(io.sql).not.toHaveBeenCalled()
})

it('never drops a database it could not create', async () => {
  const io = fake()
  io.sql.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('already exists'))
  await expect(checkDatabase(env, io)).rejects.toThrow('already exists')
  expect(io.sql).toHaveBeenCalledTimes(2)
  expect(io.transfer).not.toHaveBeenCalled()
})

it.each(['pg_dump', 'pg_restore', 'migrate'])(
  'cleans up and preserves the %s error',
  async (step) => {
    const io = fake()
    const failure = new Error(step)
    io.transfer.mockImplementation((tool, _, file) => {
      if (tool === 'pg_dump') writeFileSync(file, 'partial')
      if (tool === step) throw failure
    })
    io.migrate.mockRejectedValueOnce(failure)
    await expect(checkDatabase(env, io)).rejects.toBe(failure)
    expect(existsSync(io.transfer.mock.calls[0][2])).toBe(false)
    expect(io.stop).toHaveBeenCalledOnce()
    expect(io.sql.mock.calls[2][1]).toBe(
      io.sql.mock.calls[1][1].replace('create', 'drop').replace(' owner candidate', '') +
        ' with (force)',
    )
    if (step !== 'migrate') expect(io.migrate).not.toHaveBeenCalled()
  },
)

it.each(['create', 'migrate'])(
  'teardown waits for a late %s and drops its copy once',
  async (step) => {
    const io = fake()
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    if (step === 'create') io.sql.mockResolvedValueOnce(undefined).mockReturnValueOnce(pending)
    else io.migrate.mockReturnValueOnce(pending)
    const check = startCheckDatabase(started, io)
    await vi.waitFor(() =>
      expect(step === 'create' ? io.sql : io.migrate).toHaveBeenCalledTimes(step === 'create' ? 2 : 1),
    )
    const cleanup = check.dispose()
    expect(io.sql).toHaveBeenCalledTimes(2)
    finish()
    await cleanup
    expect(io.sql.mock.calls.map(([, sql]) => sql)).toEqual([
      'create role candidate login',
      expect.stringMatching(/^create database evals_/),
      io.sql.mock.calls[1][1].replace('create', 'drop').replace(' owner candidate', '') +
        ' with (force)',
    ])
    if (step === 'create') expect(io.transfer).not.toHaveBeenCalled()
    else expect(existsSync(io.transfer.mock.calls[0][2])).toBe(false)
  },
)

it('retries a failed drop after a migration error without losing the original failure', async () => {
  const io = fake()
  io.sql
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('busy'))
  io.migrate.mockRejectedValueOnce(new Error('invalid migration'))
  await expect(checkDatabase(env, io)).rejects.toThrow('invalid migration')
  expect(io.sql.mock.calls[3]).toEqual(io.sql.mock.calls[2])
})

it('retries cleanup after a successful check and reports persistent drop failures', async () => {
  const io = fake()
  const db = await checkDatabase(env, io)
  io.sql.mockRejectedValue(new Error('drop failed'))
  await expect(db.dispose()).rejects.toThrow('drop failed')
  expect(io.sql).toHaveBeenCalledTimes(4)
  expect(io.stop).toHaveBeenCalledOnce()
})

it('reports a failed cleanup even when preparation outlives the hook', async () => {
  const io = fake()
  io.sql
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValue(new Error('drop failed'))
  const check = startCheckDatabase(started, io)
  await Promise.resolve()
  await expect(check.dispose()).rejects.toThrow('Could not remove evaluation database')
})

it('only sends the source connection to pg_dump', async () => {
  const io = fake()
  const db = await checkDatabase(env, io)
  try {
    expect(io.sourceMajor).not.toHaveBeenCalled()
    expect(io.transfer.mock.calls[0][0]).toBe('pg_dump')
    expect(db.storage.servers!.primary.host).toMatch(/^\//)
    expect(db.storage.servers!.primary.user).toBe('candidate')
    expect(
      JSON.stringify([
        io.sql.mock.calls,
        io.transfer.mock.calls[1],
        io.migrate.mock.calls,
        db.storage,
      ]),
    ).not.toMatch(/factory|p%40ss|p@ss|54329/)
  } finally {
    await db.dispose()
  }
})

it('starts a networkless server with only its private socket mounted and removes it on setup failure', () => {
  const docker = vi.fn((args: string[]) => {
    if (args[0] === 'exec') throw new Error('init failed')
    return 'container-id'
  })
  expect(() => isolatedPostgres('/tmp/private/socket', docker)).toThrow('init failed')
  const args = docker.mock.calls[0][0]
  expect(args).toContain('--network=none')
  expect(args.filter((arg) => arg.includes('type=bind'))).toEqual([
    'type=bind,src=/tmp/private/socket,dst=/socket',
  ])
  expect(args.join(' ')).not.toMatch(/PGPASSWORD|DATABASE_URL|--publish|--privileged/)
  expect(docker).toHaveBeenLastCalledWith(['rm', '-fv', 'container-id'])
})

it('retries container removal when Docker is temporarily unavailable', () => {
  const docker = vi.fn((_args: string[]) => 'container-id')
  const stop = isolatedPostgres('/tmp/private/socket', docker)
  docker.mockImplementationOnce(() => {
    throw new Error('busy')
  })
  stop()
  expect(docker.mock.calls.slice(-2)).toEqual([
    [['rm', '-fv', 'container-id']],
    [['rm', '-fv', 'container-id']],
  ])
})

it('keeps the setup and cleanup failures when the container cannot be removed', () => {
  const docker = (args: string[]) => {
    if (args[0] === 'start') throw new Error('start failed')
    if (args[0] === 'rm') throw new Error('remove failed')
    return 'container-id'
  }
  expect(() => isolatedPostgres('/tmp/private/socket', docker)).toThrow(
    /start failed.*remove failed/,
  )
})

const commands = vi.hoisted(() => ({
  access: vi.fn<(path: string) => void>(),
  exec: vi.fn<(tool: string, args: string[]) => string>(),
  spawn:
    vi.fn<
      (tool: string, args?: string[]) => { status: number | null; error?: NodeJS.ErrnoException }
    >(),
}))
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  accessSync: commands.access,
}))
vi.mock('node:child_process', () => ({
  execFileSync: commands.exec,
  spawnSync: commands.spawn,
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

function serverCommands() {
  return commands.exec.mock.calls.filter(([, args]) => args[0] !== '--version')
}

function local(bin: string) {
  vi.stubEnv('PATH', '/test/bin')
  commands.access.mockImplementation((path) => {
    if (dirname(path) !== bin) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  })
  commands.exec.mockReturnValue('initdb (PostgreSQL) 17.4')
  commands.spawn.mockReturnValue({ status: 0 })
  return { ...fake(), localTools: postgres.localTools, transfer: postgres.transfer }
}

it.each(['/test/bin', '/usr/lib/postgresql/17/bin'])(
  'uses local PostgreSQL tools without Docker from %s',
  async (bin) => {
    const io = local(bin)
    const db = await checkDatabase(env, io)
    const socket = db.storage.servers!.primary.host
    const root = dirname(socket)
    try {
      expect(io.start).not.toHaveBeenCalled()
      expect(io.sourceMajor).toHaveBeenCalledWith(expect.objectContaining({ database: 'factory' }))
      expect(serverCommands().map(([tool]) => tool)).toEqual([
        join(bin, 'initdb'),
        join(bin, 'pg_ctl'),
      ])
      expect(serverCommands()[0][1]).toEqual(
        expect.arrayContaining([
          join(root, 'data'),
          '--auth-host=reject',
          'listen_addresses=',
          'unix_socket_directories=' + socket,
        ]),
      )
      expect(commands.spawn.mock.calls.map(([tool]) => tool)).toEqual([
        join(bin, 'pg_dump'),
        join(bin, 'pg_restore'),
      ])
      commands.exec.mockImplementationOnce((_, args) => {
        expect(args).toContain('stop')
        expect(existsSync(socket)).toBe(true)
        return ''
      })
    } finally {
      await db.dispose()
    }
    expect(serverCommands()).toHaveLength(3)
    expect(existsSync(root)).toBe(false)
  },
)

it('refuses a local initdb that differs from the source major version', async () => {
  const io = local('/test/bin')
  commands.exec.mockReturnValue('initdb (PostgreSQL) 16.9')
  await expect(checkDatabase(env, io)).rejects.toThrow(/16\.9.*source PostgreSQL 17/)
  expect(serverCommands()).toHaveLength(0)
  expect(commands.spawn).not.toHaveBeenCalled()
  expect(io.start).not.toHaveBeenCalled()
})

it('falls back to Docker when local server tools are absent', async () => {
  const io = local('/missing')
  commands.exec.mockReturnValue('container-id')
  commands.spawn.mockImplementation((tool) =>
    tool === 'docker'
      ? { status: 0 }
      : {
          status: null,
          error: Object.assign(new Error('missing'), { code: 'ENOENT' }),
        },
  )
  const db = await checkDatabase(env, { ...io, start: isolatedPostgres })
  await db.dispose()
  expect(io.sourceMajor).not.toHaveBeenCalled()
  expect(commands.spawn.mock.calls.map(([tool]) => tool)).toEqual([
    'pg_dump',
    'docker',
    'pg_restore',
    'docker',
  ])
  expect(commands.exec.mock.calls.map(([tool, args]) => [tool, args[0]])).toEqual([
    ['docker', 'create'],
    ['docker', 'start'],
    ['docker', 'exec'],
    ['docker', 'exec'],
    ['docker', 'rm'],
  ])
})

it('reports incomplete local tools without starting Docker', async () => {
  const io = local('/test/bin')
  commands.access.mockImplementation((path) => {
    if (path.endsWith('/pg_restore')) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  })
  await expect(checkDatabase(env, io)).rejects.toThrow(/pg_restore/)
  expect(io.start).not.toHaveBeenCalled()
  expect(commands.spawn).not.toHaveBeenCalled()
})

it.each(['initdb', 'start', 'migrate'])('removes local files after %s fails', async (step) => {
  const io = local('/test/bin')
  const failure = new Error(step)
  let data = ''
  commands.exec.mockImplementation((_, args) => {
    if (args[0] === '--version') return 'initdb (PostgreSQL) 17.4'
    data = args[args.indexOf('-D') + 1]
    if (args[0] === '-U') {
      mkdirSync(data)
      if (step === 'initdb') throw failure
    }
    if (args.includes('start')) {
      writeFileSync(join(data, 'postmaster.pid'), '123')
      if (step === 'start') throw failure
    }
    return ''
  })
  io.migrate.mockRejectedValue(failure)
  await expect(checkDatabase(env, io)).rejects.toBe(failure)
  expect(data).toBeTruthy()
  expect(existsSync(dirname(data))).toBe(false)
  expect(commands.exec.mock.calls.some(([, args]) => args.includes('stop'))).toBe(step !== 'initdb')
  expect(io.start).not.toHaveBeenCalled()
})

const allTools = ['initdb', 'pg_ctl', 'pg_dump', 'pg_restore']
it.each([
  { scenario: 'older clients', present: ['pg_dump', 'pg_restore'] },
  { scenario: 'an older installation', present: allTools },
  { scenario: 'an older controller', present: ['pg_ctl'] },
  { scenario: 'an older restore tool', present: ['pg_restore'] },
  ...allTools.map((stale) => ({ scenario: 'a stale ' + stale, present: allTools, stale })),
  { scenario: 'a broken client wrapper', present: ['pg_dump'], broken: true },
])('uses the complete PostgreSQL 17 installation after $scenario on PATH', async (entry) => {
  const io = local('/pg17')
  vi.stubEnv('PATH', '/earlier:/pg17')
  commands.access.mockImplementation((path) => {
    if (dirname(path) === '/pg17' || entry.present.some((name) => path === '/earlier/' + name))
      return
    throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  })
  commands.exec.mockImplementation((path) => {
    if (dirname(path) === '/pg17') return 'tool (PostgreSQL) 17.4'
    if ('broken' in entry) throw new Error('missing default cluster')
    if ('stale' in entry && path !== '/earlier/' + entry.stale) return 'tool (PostgreSQL) 17.4'
    return 'tool (PostgreSQL) 16.9'
  })
  const db = await checkDatabase(env, io)
  await db.dispose()
  expect(io.start).not.toHaveBeenCalled()
  expect(serverCommands().map(([path]) => path)).toEqual([
    '/pg17/initdb',
    '/pg17/pg_ctl',
    '/pg17/pg_ctl',
  ])
  expect(commands.spawn.mock.calls.map(([path]) => path)).toEqual([
    '/pg17/pg_dump',
    '/pg17/pg_restore',
  ])
})

it.each([
  { dump: 16, restore: 16 },
  { dump: 17, restore: 16 },
  { dump: 18, restore: 17 },
])(
  'refuses incompatible clients before startup (dump $dump, restore $restore)',
  async ({ dump, restore }) => {
    const io = local('/test/bin')
    commands.exec.mockImplementation((path) => {
      const major = path.endsWith('pg_dump') ? dump : path.endsWith('pg_restore') ? restore : 17
      return `tool (PostgreSQL) ${major}.4`
    })
    await expect(checkDatabase(env, io)).rejects.toThrow(/pg_dump and pg_restore/)
    expect(serverCommands()).toHaveLength(0)
    expect(commands.spawn).not.toHaveBeenCalled()
    expect(io.start).not.toHaveBeenCalled()
  },
)

it('gives pg_dump and pg_restore time in proportion to the size of the source database', async () => {
  // Production's database reached 2.2 GB, and a dump capped at five minutes timed out on every evals:check.
  const io = fake()
  io.sourceBytes.mockResolvedValue(2_300_000_000)
  const db = await checkDatabase(env, io)
  try {
    expect(io.transfer.mock.calls.map((c) => [c[0], c[4]])).toEqual([
      ['pg_dump', transferTimeoutMs(2_300_000_000)],
      ['pg_restore', transferTimeoutMs(2_300_000_000)],
    ])
    expect(transferTimeoutMs(2_300_000_000)).toBeGreaterThanOrEqual(15 * 60_000)
  } finally {
    await db.dispose()
  }
})

it('dumps release_check_shot without its data and restores what was dumped', async () => {
  // No evaluation reads the release check screenshots, 937 MB of production's 2.9 GB (#2000).
  const io = local('/test/bin')
  const db = await checkDatabase(env, io)
  await db.dispose()
  const [dump, restore] = commands.spawn.mock.calls
  expect(dump[0]).toBe('/test/bin/pg_dump')
  expect(dump[1]).toEqual(['-Fc', '--exclude-table-data=public.release_check_shot'])
  expect(dump[1]!.join(' ')).not.toMatch(/ingress/)
  expect(restore[0]).toBe('/test/bin/pg_restore')
  expect(restore[1]).not.toEqual(expect.arrayContaining([expect.stringMatching(/exclude/)]))
})

it('gives the setup hook more time than the transfers and the migration it starts', () => {
  // Production's 2.9 GB needed two transfers of 24 minutes each inside a hook of 15 minutes (#2000).
  for (const bytes of [0, 2_100_000_000, 2_900_000_000, 10_000_000_000]) {
    expect(setupTimeoutMs(bytes)).toBeGreaterThan(2 * transferTimeoutMs(bytes) + 120_000)
    expect(setupTimeoutMs(bytes)).toBeGreaterThan(15 * 60_000)
  }
  expect(setupTimeoutMs(2_900_000_000, 10 * 60_000)).toBeGreaterThan(
    2 * transferTimeoutMs(2_900_000_000) + 10 * 60_000,
  )
})

it('sizes the setup hook of a check from its source database', async () => {
  const io = fake()
  io.sourceBytes.mockResolvedValue(2_900_000_000)
  expect(await checkSetupTimeoutMs(env, io)).toBe(setupTimeoutMs(2_900_000_000))
  expect(io.sourceBytes).toHaveBeenCalledWith(
    expect.objectContaining({ host: 'localhost', port: 54329, database: 'factory' }),
  )
})

it.each([
  { EVALS_MODE: 'cases' },
  { EVALS_MODE: 'run' },
  { EVALS_MODE: 'check', EVALS_REVISION: '42' },
])('gives the setup hook of %o its base time without connecting', async (options) => {
  const io = fake()
  expect(await checkSetupTimeoutMs({ ...env, ...options }, io)).toBe(setupTimeoutMs(0))
  expect(io.sourceBytes).not.toHaveBeenCalled()
})

it('keeps five minutes for a small database', () => {
  expect(transferTimeoutMs(0)).toBe(5 * 60_000)
  expect(transferTimeoutMs(50_000_000)).toBe(5 * 60_000)
})

// A pid above Linux's highest pid_max (2^22), so no process can have it.
const DEAD = 2 ** 30

/** A private tmpdir for the copies, so the reaper never sees a real one. */
function scratchTmpdir() {
  const root = mkdtempSync(join(tmpdir(), 'reap-'))
  vi.stubEnv('TMPDIR', root)
  return root
}

/** `server` is the first line of data/postmaster.pid, the pid of the postmaster; none when there is no server. */
function copy(root: string, owner: number | undefined, server?: number | string) {
  const dir = mkdtempSync(join(root, 'evals-'))
  if (owner !== undefined) writeFileSync(join(dir, OWNER_FILE), String(owner))
  mkdirSync(join(dir, 'data'))
  if (server !== undefined)
    writeFileSync(join(dir, 'data', 'postmaster.pid'), `${server}\n${join(dir, 'data')}\n`)
  return dir
}

function failStop(dir: string) {
  commands.exec.mockImplementation((_, args) => {
    if (args.includes(join(dir, 'data'))) throw new Error('pg_ctl: could not send stop signal')
    return 'initdb (PostgreSQL) 17.4'
  })
}

function stops(dir: string) {
  return serverCommands().filter(([, args]) => args.includes('stop') && args.includes(join(dir, 'data')))
}

it('records the owning process in its evaluation copy', async () => {
  const root = scratchTmpdir()
  try {
    for (const io of [fake(), local('/test/bin')]) {
      const db = await checkDatabase(env, io)
      const dir = dirname(db.storage.servers!.primary.host)
      expect(dirname(dir)).toBe(root)
      expect(readFileSync(join(dir, OWNER_FILE), 'utf8')).toBe(String(process.pid))
      await db.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('stops the server of a copy whose owner died and removes its directory', async () => {
  const root = scratchTmpdir()
  try {
    const io = local('/test/bin')
    const stale = copy(root, DEAD, process.pid)
    const db = await checkDatabase(env, io)
    expect(stops(stale)).toEqual([
      ['/test/bin/pg_ctl', ['-D', join(stale, 'data'), '-m', 'fast', '-w', 'stop'], expect.anything()],
    ])
    expect(existsSync(stale)).toBe(false)
    await db.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('removes a dead copy that has no server without calling pg_ctl', async () => {
  const root = scratchTmpdir()
  try {
    for (const io of [fake(), local('/test/bin')]) {
      const stale = copy(root, DEAD)
      const db = await checkDatabase(env, io)
      expect(stops(stale)).toEqual([])
      expect(existsSync(stale)).toBe(false)
      await db.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('leaves a copy whose owner is alive and its server alone', async () => {
  const root = scratchTmpdir()
  try {
    const io = local('/test/bin')
    const live = copy(root, process.pid, process.pid)
    const db = await checkDatabase(env, io)
    await db.dispose()
    expect(stops(live)).toEqual([])
    expect(existsSync(join(live, 'data', 'postmaster.pid'))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('leaves an unowned copy in place and logs its path', async () => {
  const root = scratchTmpdir()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const io = local('/test/bin')
    const unowned = copy(root, undefined, process.pid)
    const db = await checkDatabase(env, io)
    await db.dispose()
    expect(stops(unowned)).toEqual([])
    expect(existsSync(join(unowned, 'data', 'postmaster.pid'))).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(unowned))
  } finally {
    warn.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps a stale copy whose server will not stop and still prepares the check', async () => {
  const root = scratchTmpdir()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const io = local('/test/bin')
    const stale = copy(root, DEAD, process.pid)
    failStop(stale)
    const db = await checkDatabase(env, io)
    await db.dispose()
    expect(existsSync(stale)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${stale}.*could not send stop`)))
    // Without a local pg_ctl a copy whose server is alive is kept as well.
    const docker = await checkDatabase(env, fake())
    await docker.dispose()
    expect(existsSync(stale)).toBe(true)
  } finally {
    warn.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

it('removes a dead copy whose server died with it, leaving a stale pid file', async () => {
  // A reboot or an OOM kill takes the server down too: pg_ctl stop fails and the pid file names a gone process.
  const root = scratchTmpdir()
  try {
    const io = local('/test/bin')
    const stale = copy(root, DEAD, DEAD)
    failStop(stale)
    const db = await checkDatabase(env, io)
    await db.dispose()
    expect(existsSync(stale)).toBe(false)
    const withoutPgCtl = copy(root, DEAD, DEAD)
    const docker = await checkDatabase(env, fake())
    await docker.dispose()
    expect(existsSync(withoutPgCtl)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps a dead copy whose pid file names no process it can test, and logs it', async () => {
  const root = scratchTmpdir()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const io = local('/test/bin')
    const stale = copy(root, DEAD, 'garbage')
    failStop(stale)
    const db = await checkDatabase(env, io)
    await db.dispose()
    const docker = await checkDatabase(env, fake())
    await docker.dispose()
    expect(existsSync(stale)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(stale))
  } finally {
    warn.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

it('removes a dead copy whose server went away while pg_ctl reported a failure', async () => {
  // pg_ctl -w can be killed at its timeout after the server has shut down and taken its pid file with it.
  const root = scratchTmpdir()
  try {
    const io = local('/test/bin')
    const stale = copy(root, DEAD, process.pid)
    commands.exec.mockImplementation((_, args) => {
      if (args.includes(join(stale, 'data'))) {
        rmSync(join(stale, 'data', 'postmaster.pid'))
        throw new Error('pg_ctl: timed out')
      }
      return 'initdb (PostgreSQL) 17.4'
    })
    const db = await checkDatabase(env, io)
    await db.dispose()
    expect(existsSync(stale)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// /tmp is world-writable: an evals-* entry there may have been planted by another user to make the reaper stop or
// delete what it points at. Only a real directory of this user that nobody else can write to is a copy of a run.
it.each([
  {
    scenario: 'a symlinked entry',
    plant: (root: string, target: string) => {
      const link = join(root, 'evals-link')
      symlinkSync(target, link)
      return link
    },
  },
  {
    scenario: 'a directory others can write to',
    plant: (root: string) => {
      const planted = copy(root, DEAD, DEAD)
      chmodSync(planted, 0o777)
      return planted
    },
  },
  {
    scenario: 'a symlinked owner file',
    plant: (root: string, target: string) => {
      const planted = copy(root, undefined, DEAD)
      symlinkSync(join(target, OWNER_FILE), join(planted, OWNER_FILE))
      return planted
    },
  },
  {
    scenario: 'a symlinked data directory',
    plant: (root: string, target: string) => {
      const planted = copy(root, DEAD)
      rmSync(join(planted, 'data'), { recursive: true })
      symlinkSync(join(target, 'data'), join(planted, 'data'))
      return planted
    },
  },
])('never stops or removes through $scenario', async ({ plant }) => {
  const root = scratchTmpdir()
  const elsewhere = mkdtempSync(join(tmpdir(), 'victim-'))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const target = copy(elsewhere, DEAD, DEAD)
    const planted = plant(root, target)
    const io = local('/test/bin')
    const db = await checkDatabase(env, io)
    await db.dispose()
    expect(stops(target)).toEqual([])
    expect(stops(planted)).toEqual([])
    expect(existsSync(join(target, 'data', 'postmaster.pid'))).toBe(true)
    expect(existsSync(join(planted, 'data', 'postmaster.pid'))).toBe(true)
  } finally {
    warn.mockRestore()
    rmSync(root, { recursive: true, force: true })
    rmSync(elsewhere, { recursive: true, force: true })
  }
})

it("never touches another user's copy", async () => {
  const root = scratchTmpdir()
  const uid = process.getuid!()
  try {
    const foreign = copy(root, DEAD, DEAD)
    // The copies made by this test then look like another user's.
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1)
    const db = await checkDatabase(env, local('/test/bin'))
    getuid.mockRestore()
    await db.dispose()
    expect(stops(foreign)).toEqual([])
    expect(existsSync(join(foreign, 'data', 'postmaster.pid'))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
