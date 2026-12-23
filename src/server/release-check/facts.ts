import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'

import type { Database } from '../db'
import {
  failureSignature,
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
} from '../db/schema'

import type { ReleaseCheckMode, FiledBefore, RoundFacts } from './decide'

/** Reads what `decide.ts` decides over, and decides nothing. */

/** How many of the newest releases are read: a round names the untested ones among them. */
const RELEASES_READ = 20

/** What a pass reads of the repository on GitHub. A read that fails fails the pass: no round from part of it. */
export type ReleaseSource = {
  /** The full releases (no draft, no pre-release) of the repository, newest first. */
  releases(repository: string): Promise<{ tag: string; publishedAt: Date }[]>
  /** The commit a tag points at. */
  commitOf(repository: string, tag: string): Promise<string>
}

/** A pre-release tag of the factory (`pre/...`) is never a release, even when published as one. */
const PRE_RELEASE_TAG = /^pre\//

/**
 * What the next round depends on: the newest releases of `repository` on GitHub, whoever made them (#1190), the
 * tags that already have a round and whether one still runs.
 */
export async function roundFacts(
  db: Database,
  source: ReleaseSource,
  repository: string,
  env: { mode: ReleaseCheckMode; stagingUrl: string | undefined },
): Promise<RoundFacts> {
  const releases = (await source.releases(repository))
    .filter((release) => !PRE_RELEASE_TAG.test(release.tag))
    .map((release) => ({ tag: release.tag, at: release.publishedAt }))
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

/** A stopped worker may still own a filing claim when the round is redelivered. */
export async function lastFilingClaim(db: Database, round: RoundRead) {
  const [claim] = await db
    .select({ at: failureSignature.filedAt })
    .from(failureSignature)
    .innerJoin(releaseCheckFinding, eq(failureSignature.signature, releaseCheckFinding.signature))
    .where(
      and(
        eq(releaseCheckFinding.roundId, round.id),
        eq(releaseCheckFinding.state, 'reproduced'),
        eq(failureSignature.repository, round.repository),
        isNull(failureSignature.issueNumber),
      ),
    )
    .orderBy(desc(failureSignature.filedAt))
    .limit(1)
  return claim?.at
}

/** LoopZero keeps last_error across lease expirations and sets it only when a delivery reports failure. */
export async function roundAlreadyRetried(db: Database, roundId: number, attempt: number) {
  const result = await db.execute<{ retried: boolean }>(
    sql`select last_error is not null as retried from loopzero_jobs
        where name = 'release-check-round' and input @> ${JSON.stringify({ roundId })}::jsonb
          and attempts = ${attempt} and locked_until > now() and failed_at is null
        limit 2`,
  )
  return result.rows.length === 1 && result.rows[0].retried
}
