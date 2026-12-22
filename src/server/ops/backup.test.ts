import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  backup,
  type BackupConfig,
  COUNTED,
  dumpName,
  dumpTo,
  latest,
  prune,
  restoreCheck,
  restoreDatabase,
  verifyDump,
} from './backup'

const at = (iso: string) => new Date(iso)

describe('dump names', () => {
  it('carry the UTC date and second, and sort by time', () => {
    expect(dumpName(at('2026-11-04T09:05:07Z'))).toBe('factory-20261104-090507.dump')
    const names = [dumpName(at('2026-11-04T09:05:00Z')), dumpName(at('2026-10-30T23:59:00Z'))]
    expect(latest(names)).toBe('factory-20261104-090500.dump')
  })

  it('differ for the dump of a deploy taken in the same minute as the daily one', () => {
    expect(dumpName(at('2026-11-04T03:30:02Z'))).not.toBe(dumpName(at('2026-11-04T03:30:41Z')))
  })

  it('sort a dump named to the minute among those named to the second', () => {
    expect(latest(['factory-20261104-0905.dump', 'factory-20261104-090459.dump'])).toBe(
      'factory-20261104-0905.dump',
    )
    expect(latest(['factory-20261104-0905.dump', 'factory-20261104-090501.dump'])).toBe(
      'factory-20261104-090501.dump',
    )
  })

  it('leave out files that are not dumps when asked for the newest', () => {
    expect(latest(['notes.txt', 'factory-20261104-0905.dump.counts.json'])).toBeUndefined()
  })
})

describe('prune', () => {
  const now = at('2026-11-20T12:00:00Z')

  it('removes a dump older than the days kept and keeps a newer one', () => {
    const files = [
      'factory-20261105-1200.dump',
      'factory-20261107-1200.dump',
      'factory-20261120-0300.dump',
    ]
    expect(prune(files, now, 14)).toEqual(['factory-20261105-1200.dump'])
  })

  it('keeps a dump exactly at the limit, and removes one a minute past it', () => {
    expect(prune(['factory-20261106-1200.dump'], now, 14)).toEqual([])
    expect(prune(['factory-20261106-1159.dump'], now, 14)).toEqual(['factory-20261106-1159.dump'])
  })

  it('reads the second of a dump named with one', () => {
    expect(prune(['factory-20261106-120000.dump'], now, 14)).toEqual([])
    expect(prune(['factory-20261106-115959.dump'], now, 14)).toEqual([
      'factory-20261106-115959.dump',
    ])
  })

  it('leaves alone anything that is not a dump', () => {
    expect(
      prune(['notes.txt', 'factory-20200101-0000.dump.counts.json', 'x.dump'], now, 14),
    ).toEqual([])
  })
})

describe('the dump and its restores', () => {
  // A `docker` that behaves as `docker exec [-i] <container> ...` does. `psql` answers the counts (or nothing, for
  // a drop or a create, and logs it). `pg_dump` writes $DUMP bytes, or fails when $DUMP_FAILS is set, and
  // `pg_restore` reads the whole archive from stdin and fails on one shorter than $WHOLE bytes, or when
  // $RESTORE_FAILS is set: `--list` would read only the table of contents and exit. Both refuse a pipe on the side
  // the dump is on, since a pipe from or to node means the dump went through its memory (#950). A real archive
  // here would need a real container, which these suites never start.
  const FAKE = `#!/bin/sh
case " $* " in *" pg_dump "*|*" pg_restore "*) echo "$*" >>"\${ARGS_LOG:-/dev/null}" ;; esac
case " $* " in
  *" psql "*)
    case "$*" in
      *count*) for t in task evidence stage_event ingress question decision; do echo "$t|3"; done ;;
      *) echo "$*" >>"$SQL_LOG" ;;
    esac
    exit 0 ;;
  *" pg_dump "*)
    if [ -p /dev/stdout ]; then echo "pg_dump: stdout is a pipe" >&2; exit 3; fi
    if [ -n "$DUMP_FAILS" ]; then head -c 100 /dev/zero; echo "pg_dump: error: connection lost" >&2; exit 1; fi
    head -c "$DUMP" /dev/zero; exit 0 ;;
  *" --list "*) head -c 64 >/dev/null; echo "; toc"; exit 0 ;;
esac
if [ -p /dev/stdin ]; then echo "pg_restore: stdin is a pipe" >&2; exit 3; fi
size=$(wc -c)
if [ "$size" -lt "$(cat "$WHOLE")" ]; then echo "pg_restore: error: could not read from input file: end of file" >&2; exit 1; fi
case " $* " in *" -d "*) if [ -n "$RESTORE_FAILS" ]; then echo "pg_restore: error: relation exists" >&2; exit 1; fi ;; esac
if [ -n "$VERIFY_FAILS" ]; then echo "pg_restore: error: bad archive" >&2; exit 1; fi
exit 0
`
  const ENV = [
    'WHOLE',
    'DUMP',
    'DUMP_FAILS',
    'RESTORE_FAILS',
    'VERIFY_FAILS',
    'SQL_LOG',
    'ARGS_LOG',
  ]
  let dir: string
  let path: string
  const saved = process.env.PATH
  const c: BackupConfig = { container: 'pg', user: 'factory', db: 'factory', dir: '', keepDays: 14 }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'backup-check-'))
    writeFileSync(join(dir, 'docker'), FAKE)
    chmodSync(join(dir, 'docker'), 0o755)
    process.env.PATH = `${dir}:${saved}`
    process.env.WHOLE = join(dir, 'whole')
    process.env.SQL_LOG = join(dir, 'sql.log')
    writeFileSync(process.env.SQL_LOG!, '')
    path = join(dir, 'factory.dump')
    c.dir = join(dir, 'backups')
  })

  afterEach(() => {
    process.env.PATH = saved
    for (const k of ENV) delete process.env[k]
  })

  const dump = (bytes: number, whole = bytes) => {
    writeFileSync(path, Buffer.alloc(bytes, 7))
    writeFileSync(process.env.WHOLE!, String(whole))
  }

  // Larger than the 1 MiB a child's output may hold by default, so a dump that went through memory without a
  // `maxBuffer` fails here as well as at the fake's pipe test. A dump past 1 GiB is the same path, only longer.
  const LARGE = 8 * 1024 * 1024

  it('accepts a dump larger than a pipe holds', () => {
    dump(4 * 1024 * 1024)
    expect(() => verifyDump(c, path)).not.toThrow()
  })

  it('refuses a dump that ends before the archive does, with what pg_restore said', () => {
    dump(1000, 5000)
    expect(() => verifyDump(c, path)).toThrow(/factory\.dump cannot be restored: .*end of file/)
  })

  it('writes the dump straight to a file of mode 600 and checks all of it', () => {
    process.env.DUMP = String(LARGE)
    writeFileSync(process.env.WHOLE!, String(LARGE))
    const { path: written } = backup(c, at('2026-11-29T03:30:00Z'))
    expect(written).toBe(join(c.dir, 'factory-20261129-033000.dump'))
    expect(statSync(written).size).toBe(LARGE)
    expect(statSync(written).mode & 0o777).toBe(0o600)
    expect(existsSync(`${written}.counts.json`)).toBe(true)
  })

  it('fails a dump that pg_dump did not finish, and leaves no part of it behind', () => {
    process.env.DUMP_FAILS = '1'
    expect(() => backup(c, at('2026-11-29T03:30:00Z'))).toThrow(/pg_dump failed: .*connection lost/)
    expect(readdirSync(c.dir)).toEqual([])
  })

  it('restores the newest dump from its file and compares the counts', () => {
    process.env.DUMP = String(LARGE)
    writeFileSync(process.env.WHOLE!, String(LARGE))
    backup(c, at('2026-11-29T03:30:00Z'))
    expect(restoreCheck(c)).toMatchObject({
      dump: 'factory-20261129-033000.dump',
      ok: true,
      wrong: [],
    })
  })

  it('fails the check when pg_restore fails, and drops the scratch database', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    backup(c, at('2026-11-29T03:30:00Z'))
    process.env.RESTORE_FAILS = '1'
    writeFileSync(process.env.SQL_LOG!, '')
    expect(() => restoreCheck(c)).toThrow(/pg_restore failed: .*relation exists/)
    expect(readFileSync(process.env.SQL_LOG!, 'utf8').trim().split('\n').at(-1)).toMatch(
      /drop database if exists factory_restore_check/,
    )
  })

  it('restores the factory database itself from a dump of the backups, dropped and created again (#1188)', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    const { path: made, sha256 } = backup(c, at('2026-11-29T03:30:00Z'))
    writeFileSync(process.env.SQL_LOG!, '')
    restoreDatabase(c, made, sha256)
    expect(readFileSync(process.env.SQL_LOG!, 'utf8').trim().split('\n')).toEqual([
      expect.stringMatching(/-d postgres .*drop database if exists "factory" with \(force\)/),
      expect.stringMatching(/-d postgres .*create database "factory"$/),
    ])
  })

  it('replaces exactly the database it dumped', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    process.env.ARGS_LOG = join(dir, 'args.log')
    const other = { ...c, db: 'factory_prod' }
    const { path: made, sha256 } = backup(other, at('2026-11-29T03:30:00Z'))
    writeFileSync(process.env.SQL_LOG!, '')
    restoreDatabase(other, made, sha256)
    const args = readFileSync(process.env.ARGS_LOG, 'utf8')
    expect(args).toMatch(/pg_dump -U factory -Fc factory_prod\n/)
    expect(args).toMatch(/pg_restore -U factory -d factory_prod --no-owner\n/)
    expect(readFileSync(process.env.SQL_LOG!, 'utf8')).toMatch(
      /drop database if exists "factory_prod" with \(force\)[^]*create database "factory_prod"/,
    )
  })

  it('refuses a database name Postgres would fold or need quoting for, and drops nothing', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    const { path: made, sha256 } = backup(c, at('2026-11-29T03:30:00Z'))
    writeFileSync(process.env.SQL_LOG!, '')
    for (const db of [
      'Factory',
      'fac-tory',
      'factory;drop',
      '',
      'postgres',
      'template0',
      'template1',
    ])
      expect(() => restoreDatabase({ ...c, db }, made, sha256), db).toThrow(
        /is not a database the restore can replace/,
      )
    expect(readFileSync(process.env.SQL_LOG!, 'utf8')).toBe('')
  })

  it('fails the restore with what pg_restore said', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    const { path: made, sha256 } = backup(c, at('2026-11-29T03:30:00Z'))
    process.env.RESTORE_FAILS = '1'
    writeFileSync(process.env.SQL_LOG!, '')
    // The dump read whole, the database replaced: the failure is the restore's own, reported as such.
    expect(() => restoreDatabase(c, made, sha256)).toThrow(/pg_restore failed: .*relation exists/)
    expect(readFileSync(process.env.SQL_LOG!, 'utf8')).toMatch(/drop database[^]*create database/)
  })

  it('drops nothing when pg_restore cannot read the dump it would restore', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    const { path: made, sha256 } = backup(c, at('2026-11-29T03:30:00Z'))
    process.env.VERIFY_FAILS = '1'
    writeFileSync(process.env.SQL_LOG!, '')
    expect(() => restoreDatabase(c, made, sha256)).toThrow(/cannot be restored: .*bad archive/)
    expect(readFileSync(process.env.SQL_LOG!, 'utf8')).toBe('')
  })

  it('restores only the very dump the backup made: another content under its name drops nothing', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    const { path: made, sha256 } = backup(c, at('2026-11-29T03:30:00Z'))
    writeFileSync(made, Buffer.alloc(2048, 1))
    writeFileSync(process.env.SQL_LOG!, '')
    expect(() => restoreDatabase(c, made, sha256)).toThrow(/is not the dump the deploy made/)
    expect(readFileSync(process.env.SQL_LOG!, 'utf8')).toBe('')
  })

  it('refuses a damaged dump before dropping anything, though its digest was recorded', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    const { path: made, sha256 } = backup(c, at('2026-11-29T03:30:00Z'))
    writeFileSync(process.env.WHOLE!, '4096')
    writeFileSync(process.env.SQL_LOG!, '')
    expect(() => restoreDatabase(c, made, sha256)).toThrow(/cannot be restored: .*end of file/)
    expect(readFileSync(process.env.SQL_LOG!, 'utf8')).toBe('')
  })

  it('never writes over a dump of the same second: the second backup takes the next name', () => {
    process.env.DUMP = '2048'
    writeFileSync(process.env.WHOLE!, '2048')
    const first = backup(c, at('2026-11-29T03:30:00Z'))
    const kept = readFileSync(first.path)
    process.env.DUMP = '4096'
    writeFileSync(process.env.WHOLE!, '4096')
    const second = backup(c, at('2026-11-29T03:30:00Z'))
    expect(second.path).not.toBe(first.path)
    expect(second.path).toMatch(/factory-20261129-033001\.dump$/)
    expect(readFileSync(first.path).equals(kept)).toBe(true)
    expect(() => dumpTo(c, first.path)).toThrow(/EEXIST/)
    expect(readFileSync(first.path).equals(kept)).toBe(true)
  })

  it('restores only a dump of the backups, and drops nothing for another file', () => {
    dump(2048)
    writeFileSync(process.env.SQL_LOG!, '')
    expect(() => restoreDatabase(c, path, '')).toThrow(/is not a dump of/)
    expect(() => restoreDatabase(c, join(c.dir, 'factory-20261129-033000.dump'), '')).toThrow(
      /does not exist/,
    )
    expect(readFileSync(process.env.SQL_LOG!, 'utf8')).toBe('')
  })
})

describe('a backup', () => {
  // A \`docker exec\` that answers psql with a count for every counted table, pg_dump with a few bytes, and
  // pg_restore by reading the archive and exiting with $RESTORE_EXIT.
  const FAKE = `#!/bin/sh
case " $* " in
  *" psql "*) for t in ${COUNTED.join(' ')}; do echo "$t|1"; done ;;
  *" pg_dump "*) printf 'dump' ;;
  *" pg_restore "*) cat >/dev/null; exit "\${RESTORE_EXIT:-0}" ;;
esac
`
  let root: string
  const saved = process.env.PATH

  beforeEach(() => {
    // A space and an accent, where a \`file://\` URL and the path differ.
    root = join(mkdtempSync(join(tmpdir(), 'backup-run-')), 'pasta com espaço')
    mkdirSync(join(root, 'bin'), { recursive: true })
    writeFileSync(join(root, 'bin', 'docker'), FAKE)
    chmodSync(join(root, 'bin', 'docker'), 0o755)
    process.env.PATH = `${join(root, 'bin')}:${saved}`
  })

  afterEach(() => {
    process.env.PATH = saved
    delete process.env.RESTORE_EXIT
    rmSync(join(root, '..'), { recursive: true, force: true })
  })

  it('refuses a retention that would prune the dump it makes, before dumping anything', () => {
    const dir = join(root, 'backups')
    for (const keepDays of [0, Number(''), Number.NaN, -1, 0.5]) {
      const c = { container: 'pg', user: 'factory', db: 'factory', dir, keepDays }
      expect(() => backup(c, new Date('2026-11-29T10:00:00.900Z')), String(keepDays)).toThrow(
        /KEEP_DAYS must be a whole number of days/,
      )
    }
    expect(existsSync(dir)).toBe(false)
  })

  it('keeps the dump it just made and prunes the one past the limit, though names drop the milliseconds', () => {
    const dir = join(root, 'backups')
    const c = { container: 'pg', user: 'factory', db: 'factory', dir, keepDays: 1 }
    // The first name, rounded down to the second, is a day and 950 ms before the second backup: past its limit.
    const { path, pruned } = backup(c, new Date('2026-11-29T10:00:00.900Z'))
    expect(existsSync(path)).toBe(true)
    expect(pruned).toEqual([])
    const later = backup(c, new Date('2026-11-30T10:00:00.950Z'))
    expect(later.pruned).toEqual([path.split('/').at(-1)])
    expect(existsSync(later.path)).toBe(true)
  })

  it('removes a dump that fails its verification, so it is never the latest', () => {
    process.env.RESTORE_EXIT = '1'
    const dir = join(root, 'backups')
    const c = { container: 'pg', user: 'factory', db: 'factory', dir, keepDays: 14 }

    expect(() => backup(c, new Date('2026-11-29T10:00:00Z'))).toThrow(/cannot be restored/)
    expect(readdirSync(dir)).toEqual([])
    expect(latest(readdirSync(dir))).toBeUndefined()
  })
})
