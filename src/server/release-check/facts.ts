import { and, asc, desc, eq, inArray, isNotNull, ne } from 'drizzle-orm'

import type { Database } from '../db'
import {
  delivery,
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
  task,
} from '../db/schema'

import type { ReleaseCheckMode, FiledBefore, RoundFacts } from './decide'

/** Reads what `decide.ts` decides over, and decides nothing. */

/** How many of the newest releases are read: a round names the untested ones among them. */
const RELEASES_READ = 20

/**
 * What the next round depends on: the newest releases the factory delivered for `repository` (one per tag,
 * the earliest delivery of each), the tags that already have a round and whether one still runs.
 */
export async function roundFacts(
  db: Database,
  repository: string,
  env: { mode: ReleaseCheckMode; stagingUrl: string | undefined },
): Promise<RoundFacts> {
  const delivered = await db
    .select({ tag: delivery.tag, sha: delivery.sha, at: delivery.at })
    .from(delivery)
    .innerJoin(task, eq(task.id, delivery.taskId))
    .where(and(eq(task.repository, repository), eq(delivery.kind, 'release')))
    .orderBy(desc(delivery.at))
    .limit(RELEASES_READ * 10)
  const byTag = new Map<string, { tag: string; sha: string; at: Date }>()
  // Newest first, so the last row written for a tag is its earliest delivery: when the release came out.
  for (const row of delivered) byTag.set(row.tag, row)
  const releases = [...byTag.values()]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, RELEASES_READ)
  const rounds = await db
    .select({ tag: releaseCheckRound.tag, state: releaseCheckRound.state })
    .from(releaseCheckRound)
    .where(eq(releaseCheckRound.repository, repository))
  return {
    mode: env.mode,
    stagingUrl: env.stagingUrl,
    releases,
    tested: rounds.map((round) => round.tag),
    running: rounds.some((round) => round.state === 'running'),
  }
}

export type RoundRead = typeof releaseCheckRound.$inferSelect

/** A round with its journeys and findings, oldest first. Throws for a round that does not exist. */
export async function roundProgress(db: Database, roundId: number) {
  const [round] = await db.select().from(releaseCheckRound).where(eq(releaseCheckRound.id, roundId))
  if (!round) throw new Error(`release check round ${roundId} does not exist`)
  const journeys = await db
    .select()
    .from(releaseCheckJourney)
    .where(eq(releaseCheckJourney.roundId, roundId))
    .orderBy(asc(releaseCheckJourney.id))
  const findings = await db
    .select()
    .from(releaseCheckFinding)
    .where(eq(releaseCheckFinding.roundId, roundId))
    .orderBy(asc(releaseCheckFinding.id))
  return { round, journeys, findings }
}

type FindingRow = typeof releaseCheckFinding.$inferSelect
export type FiledFinding = FindingRow & FiledBefore

/**
 * The findings earlier rounds of the repository filed (`filed`, `verified`, `reopened`), each with whether
 * GitHub says its issue is closed now. An issue that cannot be read fails the pass: a round never calls gone
 * what it did not read.
 */
export async function filedBefore(
  deps: {
    db: Database
    issueClosed: (repository: string, issueNumber: number) => Promise<boolean>
  },
  round: RoundRead,
): Promise<FiledFinding[]> {
  const rows = await deps.db
    .select({ finding: releaseCheckFinding })
    .from(releaseCheckFinding)
    .innerJoin(releaseCheckRound, eq(releaseCheckRound.id, releaseCheckFinding.roundId))
    .where(
      and(
        eq(releaseCheckRound.repository, round.repository),
        ne(releaseCheckFinding.roundId, round.id),
        inArray(releaseCheckFinding.state, ['filed', 'verified', 'reopened']),
        isNotNull(releaseCheckFinding.issueNumber),
      ),
    )
    .orderBy(asc(releaseCheckFinding.id))
  const filed: FiledFinding[] = []
  for (const { finding } of rows) {
    filed.push({
      ...finding,
      state: finding.state as FiledBefore['state'],
      issueClosed: await deps.issueClosed(round.repository, finding.issueNumber!),
    })
  }
  return filed
}
