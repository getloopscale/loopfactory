import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import pg from 'pg'

import { readDatabaseUrl } from './config'

/**
 * The check every service process runs before it starts (`pnpm db:check`, the `ExecStartPre` of the units in
 * `ops/systemd`). No process migrates when it starts: a deploy applies the migrations only after the build passed
 * (#641), and a restart in between would apply them with no build that can read them (#798). A migration the
 * checkout holds and the database lacks stops the start and names it; a first install runs `pnpm db:migrate` by hand
 * before it starts the services.
 *
 * Drizzle applies a migration when its journal `when` is later than the newest `created_at` in
 * `drizzle.__drizzle_migrations`, so that is the rule used here, not the file number.
 */

export type Journal = { entries: { tag: string; when: number }[] }

/** Names of the journal entries newer than `applied` (the newest created_at, 0 for none), in order. */
export function pendingMigrations(journal: Journal, applied: number): string[] {
  return journal.entries.filter((e) => e.when > applied).map((e) => e.tag)
}

/**
 * Journal entries dated in the future when they were written, by hand with a round number instead of by
 * `drizzle-kit generate` (#1841). Production already applied them with these values, so they stay; they are the only
 * entries allowed a `when` after the present, and every later entry must still sort after them. 0114 was dated after
 * 0113 by hand so that drizzle would run it at all, and 0115 after 0114 for the same reason, since a migration generated
 * before 0114's date would sort before it; 0116 (#1884) follows 0115 by one millisecond the same way, and 0117 (#1965)
 * follows 0116 by one, and 0118 (#2008) follows 0117 by one, 0119 (#2019) follows 0118 by one, and 0120 (#2017)
 * follows 0119 by one.
 */
export const FUTURE_DATED_APPLIED: readonly string[] = [
  '0112_calibration_drawn',
  '0113_calibration_pass_probability',
  '0114_agent_run_own_cost',
  '0115_agent_run_agent_version',
  '0116_looptrace_calibration_destination',
  '0117_watch_revert_state',
  '0118_watch_monitor_shared',
  '0119_release_check_finding_refusal',
  '0120_agent_run_model_usage',
]

/**
 * What is wrong with a journal at `now` (epoch ms), one line per entry, empty when nothing is. Since drizzle applies
 * only an entry later than the newest one applied, an entry not later than the one before it is skipped on a
 * database that holds that one, and an entry dated in the future hides every migration generated before that date
 * (#1841).
 */
export function journalProblems(journal: Journal, now: number): string[] {
  const problems: string[] = []
  let previous: { tag: string; when: number } | undefined
  for (const entry of journal.entries) {
    if (previous && !(entry.when > previous.when))
      problems.push(
        `${entry.tag}: when ${entry.when} is not later than ${previous.tag} (${previous.when}); drizzle would skip it`,
      )
    if (entry.when > now && !FUTURE_DATED_APPLIED.includes(entry.tag))
      problems.push(
        `${entry.tag}: when ${entry.when} is after now (${now}); a journal entry comes from drizzle-kit generate`,
      )
    previous = entry
  }
  return problems
}

const APPLIED = 'select coalesce(max(created_at), 0) as applied from drizzle.__drizzle_migrations'

type Queryable = { query: (sql: string) => Promise<{ rows: { applied?: unknown }[] }> }

/**
 * Whether a process may start on the database `client` reaches: it only reads, and never migrates. A history that
 * cannot be read is a refusal too: starting on a schema nobody checked is what the refusal is for. Never names the URL.
 */
export async function startupCheck(
  client: Queryable,
  journal: Journal,
): Promise<{ ok: boolean; message: string }> {
  let applied: number
  try {
    const { rows } = await client.query(APPLIED)
    applied = Number(rows[0]?.applied)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      message: `could not read the applied migrations (${reason}); a new database is migrated with pnpm db:migrate`,
    }
  }
  if (!Number.isFinite(applied))
    return { ok: false, message: 'the applied migrations could not be read' }
  const pending = pendingMigrations(journal, applied)
  if (pending.length === 0) return { ok: true, message: '' }
  return {
    ok: false,
    message: [
      'migrations are pending and this process does not apply them; the deploy applies them with pnpm db:migrate after the build:',
      ...pending.map((tag) => `  ${tag}`),
    ].join('\n'),
  }
}

async function main() {
  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as Journal
  const client = new pg.Client({ connectionString: readDatabaseUrl() })
  try {
    await client.connect()
  } catch (error) {
    throw new Error(
      `could not connect to the database: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  try {
    const result = await startupCheck(client, journal)
    if (!result.ok) throw new Error(result.message)
  } finally {
    await client.end().catch(() => {})
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`refusing to start: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
