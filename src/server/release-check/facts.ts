import { and, asc, eq, inArray, isNotNull, lt } from 'drizzle-orm'

import type { Database } from '../db'
import {
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
  setting,
  task,
} from '../db/schema'
import { parsePause, type ProviderPause } from '../factory/provider-pause'
import { readPause } from '../factory/provider-pause-store'

import type { ReleaseCheckMode, FiledBefore, RoundFacts, FindingState } from './decide'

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

/**
 * Where the wait after a round whose agents hit their quota is kept (#1558), as a `ProviderPause`: in `setting`, as
 * the sandbox provider's pause is, so every process reads the same one.
 */
export const QUOTA_PAUSE_KEY = 'release_check.quota_pause'

/** The quota wait stored, or nothing when none is stored or what is stored is not one. */
export async function readQuotaPause(db: Database): Promise<ProviderPause | null> {
  const [row] = await db.select().from(setting).where(eq(setting.key, QUOTA_PAUSE_KEY))
  return parsePause(row?.value)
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
  env: { mode: ReleaseCheckMode; stagingUrl: string | undefined; now?: Date },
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
    tested: rounds.filter((r) => r.state !== 'blocked').map((r) => r.tag),
    blocked: rounds.filter((r) => r.state === 'blocked').map((r) => r.tag),
    pause: await readPause(db),
    quotaPause: await readQuotaPause(db),
    now: env.now ?? new Date(),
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
export type FiledFinding = FindingRow & FiledBefore & { mergedSha: string | null }

/** Verification changes the verdict, never which round created the issue. */
export const FILED_STATES: FindingState[] = ['filed', 'verified', 'reopened']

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
  signatures?: string[],
): Promise<FiledFinding[]> {
  const rows = await deps.db
    .select({ finding: releaseCheckFinding, mergedSha: task.mergedSha })
    .from(releaseCheckFinding)
    .innerJoin(releaseCheckRound, eq(releaseCheckRound.id, releaseCheckFinding.roundId))
    .leftJoin(
      task,
      and(
        eq(task.repository, releaseCheckRound.repository),
        eq(task.issueNumber, releaseCheckFinding.issueNumber),
      ),
    )
    .where(
      and(
        eq(releaseCheckRound.repository, round.repository),
        lt(releaseCheckFinding.roundId, round.id),
        signatures ? inArray(releaseCheckFinding.signature, signatures) : undefined,
        inArray(releaseCheckFinding.state, FILED_STATES),
        isNotNull(releaseCheckFinding.issueNumber),
      ),
    )
    .orderBy(asc(releaseCheckFinding.id))
  const filed: FiledFinding[] = []
  for (const { finding, mergedSha } of rows) {
    filed.push({
      mergedSha,
      ...finding,
      state: finding.state as FiledBefore['state'],
      issueClosed: await deps.issueClosed(round.repository, finding.issueNumber!),
    })
  }
  return filed
}
