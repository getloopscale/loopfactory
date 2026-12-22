// Daily backup of the factory's database, and the check that a backup can be restored.
//
//   pnpm backup          dump, verify pg_restore reads all of it, prune old ones
//   pnpm backup:check    restore the latest dump into a scratch database and compare counts
//
// The dump is made inside the Postgres container (so the client always matches the server), written to
// BACKUP_DIR with mode 600, and kept for KEEP_DAYS. Rows only ever get added to the tables that are
// counted, so a restore is right when each count lies between the count taken just before the dump and
// the one taken just after it. `aifactory-backup.timer` (ops/systemd) runs it every day at 03:30.
import { execFileSync, spawnSync, type StdioOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The seconds, since a deploy may take a dump of its own in the minute of the daily one. Dumps named before them, to
// the minute, are still found and pruned.
const NAME = /^factory-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})?\.dump$/
export const COUNTED = ['task', 'evidence', 'stage_event', 'ingress', 'question', 'decision']

export type BackupConfig = {
  container: string
  user: string
  db: string
  dir: string
  keepDays: number
}

type Counts = Record<string, number>

export const dumpName = (now: Date) => {
  const p = (n: number) => String(n).padStart(2, '0')
  return `factory-${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}.dump`
}

/** The dumps to delete: older than `keepDays` by the date in their name. Files that are not dumps are left alone. */
export function prune(files: string[], now: Date, keepDays: number): string[] {
  const limit = now.getTime() - keepDays * 86_400_000
  return files.filter((f) => {
    const m = NAME.exec(f)
    return m !== null && Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)) < limit
  })
}

/** The newest dump in a list, by the date in its name. */
export const latest = (files: string[]): string | undefined =>
  files
    .filter((f) => NAME.test(f))
    .sort()
    .at(-1)

export const configFromEnv = (env: NodeJS.ProcessEnv = process.env): BackupConfig => ({
  container: env.BACKUP_CONTAINER ?? 'aifactory-postgres-1',
  user: env.BACKUP_PG_USER ?? 'factory',
  db: env.BACKUP_DB ?? 'factory',
  dir: env.BACKUP_DIR ?? join(homedir(), 'backups', 'aifactory'),
  keepDays: Number(env.KEEP_DAYS ?? 14),
})

// Only for psql, whose answers are a few lines. The dump never passes through here: see `streamed`.
const docker = (c: BackupConfig, args: string[]) =>
  execFileSync('docker', ['exec', c.container, ...args])

/**
 * Runs `docker exec` with the dump on a file descriptor instead of in memory: `stdin` or `stdout` is the open
 * file, so the dump goes between the file and the container however large it is (#950). Throws with `what`
 * and what the command printed when it does not start, is killed or exits other than 0.
 */
function streamed(c: BackupConfig, args: string[], stdio: StdioOptions, what: string) {
  const first = Array.isArray(stdio) ? stdio[0] : stdio
  const run = spawnSync(
    'docker',
    ['exec', ...(first === 'ignore' ? [] : ['-i']), c.container, ...args],
    { stdio },
  )
  if (run.error) throw new Error(`${what}: ${run.error.message}`)
  if (run.status !== 0) {
    const why = run.signal ? `killed by ${run.signal}` : String(run.stderr ?? '').trim()
    throw new Error(`${what}: ${why}`)
  }
}

/** Opens `path` with `flags`, hands the descriptor to `use` and always closes it. */
function withFile<T>(
  path: string,
  flags: string,
  mode: number | undefined,
  use: (fd: number) => T,
) {
  const fd = openSync(path, flags, mode)
  try {
    return use(fd)
  } finally {
    closeSync(fd)
  }
}

/** Reads the dump from its file into `pg_restore` run with `args`. */
const restoreFrom = (c: BackupConfig, path: string, args: string[], what: string) =>
  withFile(path, 'r', undefined, (fd) =>
    streamed(c, ['pg_restore', ...args], [fd, 'ignore', 'pipe'], what),
  )

/**
 * Writes `pg_dump` of the database to `path`, mode 600, and removes what it wrote when the dump fails. The file is
 * created here or not at all (`wx`): a dump that already has the name is never truncated, so two backups of the same
 * second (the daily one and a deploy's) never write into each other.
 */
export function dumpTo(c: BackupConfig, path: string) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    streamed(c, ['pg_dump', '-U', c.user, '-Fc', c.db], ['ignore', fd, 'pipe'], `pg_dump failed`)
  } catch (e) {
    closeSync(fd)
    unlinkSync(path)
    throw e
  }
  closeSync(fd)
  chmodSync(path, 0o600)
}

/** The SHA-256 of what the open file holds, read by position so the descriptor's offset stays where it was. */
function digestOf(fd: number) {
  const hash = createHash('sha256')
  const chunk = Buffer.alloc(1024 * 1024)
  for (let at = 0; ;) {
    const read = readSync(fd, chunk, 0, chunk.length, at)
    if (read === 0) return hash.digest('hex')
    hash.update(chunk.subarray(0, read))
    at += read
  }
}

/** The SHA-256 of the file at `path`. */
export const digestFile = (path: string) => withFile(path, 'r', undefined, digestOf)

const sql = (c: BackupConfig, db: string, query: string) =>
  docker(c, ['psql', '-U', c.user, '-d', db, '-tAc', query]).toString().trim()

export function countsOf(c: BackupConfig, db: string): Counts {
  const parts = COUNTED.map((t) => `select '${t}', count(*) from ${t}`).join(' union all ')
  return Object.fromEntries(
    sql(c, db, parts)
      .split('\n')
      .map((line) => line.split('|'))
      .map(([t, n]) => [t, Number(n)]),
  )
}

/**
 * Throws unless pg_restore reads the whole dump. `--list` was not enough: it reads only the table of contents,
 * so it took a truncated dump for a good one, and it exits before reading the rest of stdin, which broke the
 * pipe once a dump outgrew it (getloopscale/loopfactory#3). Restoring to /dev/null reads every block.
 */
export function verifyDump(c: BackupConfig, path: string) {
  restoreFrom(c, path, ['-f', '/dev/null'], `${path} cannot be restored`)
}

export function backup(c: BackupConfig = configFromEnv(), now = new Date()) {
  // A KEEP_DAYS of 0, blank or not a number would prune every dump, the one just made included.
  if (!Number.isInteger(c.keepDays) || c.keepDays < 1)
    throw new Error(`KEEP_DAYS must be a whole number of days, at least 1, not ${c.keepDays}`)
  mkdirSync(c.dir, { recursive: true, mode: 0o700 })
  // A name another backup already took is never written over: the next second is tried.
  let path = ''
  for (let i = 0; ; i++) {
    path = join(c.dir, dumpName(new Date(now.getTime() + i * 1000)))
    if (!existsSync(path) || i >= 9) break
  }
  const before = countsOf(c, c.db)
  dumpTo(c, path)
  const after = countsOf(c, c.db)
  try {
    verifyDump(c, path)
  } catch (error) {
    // A dump that cannot be restored is no backup, and `latest` would pick it for the next check.
    unlinkSync(path)
    throw error
  }
  const sha256 = digestFile(path)
  writeFileSync(`${path}.counts.json`, JSON.stringify({ before, after }), { mode: 0o600 })
  // The dump just made is never pruned, whatever its name says of its age.
  const gone = prune(readdirSync(c.dir), now, c.keepDays).filter((f) => join(c.dir, f) !== path)
  for (const f of gone) {
    unlinkSync(join(c.dir, f))
    if (existsSync(join(c.dir, `${f}.counts.json`))) unlinkSync(join(c.dir, `${f}.counts.json`))
  }
  return { path, sha256, pruned: gone }
}

/** Restores the newest dump into a scratch database and says whether the counts are the ones it was made from. */
export function restoreCheck(c: BackupConfig = configFromEnv()) {
  const newest = latest(readdirSync(c.dir))
  if (!newest) throw new Error(`no dump in ${c.dir}`)
  const path = join(c.dir, newest)
  const { before, after } = JSON.parse(readFileSync(`${path}.counts.json`, 'utf8')) as {
    before: Counts
    after: Counts
  }
  const scratch = `${c.db}_restore_check`
  sql(c, 'postgres', `drop database if exists ${scratch}`)
  sql(c, 'postgres', `create database ${scratch}`)
  try {
    restoreFrom(c, path, ['-U', c.user, '-d', scratch, '--no-owner'], 'pg_restore failed')
    const counts = countsOf(c, scratch)
    const wrong = COUNTED.filter((t) => counts[t] < before[t] || counts[t] > after[t])
    return { dump: newest, counts, expected: { before, after }, ok: wrong.length === 0, wrong }
  } finally {
    sql(c, 'postgres', `drop database if exists ${scratch}`)
  }
}

/** The databases the restore connects to (or Postgres needs), which it therefore cannot drop. */
const MAINTENANCE = new Set(['postgres', 'template0', 'template1'])

/**
 * A database the restore can drop and create again as pg_dump read it: a name Postgres keeps as written (an unquoted
 * `Factory` would be folded to `factory`), and not one the restore itself connects to.
 */
export const isDatabaseName = (name: string) =>
  /^[a-z_][a-z0-9_]*$/.test(name) && !MAINTENANCE.has(name)

/**
 * Puts the factory's database back as `path` holds it (#1188): a self-deploy whose migrations ran and whose release
 * did not come up restores the dump it made just before them. The database is dropped and created again, so a
 * table a migration added does not survive next to the restored ones; its connections are ended (`with (force)`),
 * which is why the caller stops the server and the workers first. Only a dump named like the ones `backup` makes,
 * inside `dir`, is restored, and only the very file `backup` returned: its SHA-256 must be `sha256`, and pg_restore
 * must read all of it, before anything is dropped. The file is opened once for both reads, so what was checked is
 * what is restored.
 */
export function restoreDatabase(c: BackupConfig, path: string, sha256: string) {
  const name = path.split('/').at(-1) ?? ''
  if (!NAME.test(name) || join(c.dir, name) !== path)
    throw new Error(`${path} is not a dump of ${c.dir}`)
  if (!existsSync(path)) throw new Error(`${path} does not exist`)
  // Only a name Postgres keeps as written: an unquoted `Factory` would be folded to `factory`, another database
  // than the one pg_dump read. Quoted as well, so the statement names exactly that one.
  if (!isDatabaseName(c.db))
    throw new Error(`${JSON.stringify(c.db)} is not a database the restore can replace`)
  withFile(path, 'r', undefined, (checked) =>
    withFile(path, 'r', undefined, (restored) => {
      const [a, b] = [fstatSync(checked), fstatSync(restored)]
      if (a.ino !== b.ino || a.dev !== b.dev) throw new Error(`${path} changed while it was opened`)
      const found = digestOf(checked)
      if (found !== sha256)
        throw new Error(`${path} is not the dump the deploy made (sha256 ${found}, not ${sha256})`)
      streamed(
        c,
        ['pg_restore', '-f', '/dev/null'],
        [checked, 'ignore', 'pipe'],
        `${path} cannot be restored`,
      )
      sql(c, 'postgres', `drop database if exists "${c.db}" with (force)`)
      sql(c, 'postgres', `create database "${c.db}"`)
      streamed(
        c,
        ['pg_restore', '-U', c.user, '-d', c.db, '--no-owner'],
        [restored, 'ignore', 'pipe'],
        'pg_restore failed',
      )
    }),
  )
}

/** One query of the factory's database through the container, answered as psql prints it unaligned. */
export const query = (c: BackupConfig, text: string) => sql(c, c.db, text)

const isEntryPoint = (url: string, argv1: string | undefined) =>
  argv1 !== undefined && fileURLToPath(url) === realpathSync(argv1)

if (isEntryPoint(import.meta.url, process.argv[1])) {
  if (process.argv.includes('--check')) {
    const result = restoreCheck()
    console.log(JSON.stringify(result))
    process.exit(result.ok ? 0 : 1)
  }
  const result = backup()
  console.log(JSON.stringify({ event: 'backup', ...result }))
}
