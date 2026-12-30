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
