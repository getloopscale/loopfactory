import { asc, desc, eq, inArray } from 'drizzle-orm'

import type { ReleaseCheckBoard, ReleaseCheckRoundView } from '../../shared/panel'
import type { Database } from '../db'
import { releaseCheckFinding, releaseCheckJourney, releaseCheckRound } from '../db/schema'
import { evidenceView } from '../release-check/evidence'
import { JOURNEYS } from '../release-check/journeys'

/**
 * The release check board: the newest rounds of `repository`, each with its journeys in the order they
 * were planned and its findings in the order they were seen. It reads and changes nothing.
 */
export async function releaseCheckBoard(
  db: Database,
  repository: string,
  env: { mode: ReleaseCheckBoard['mode']; staging: boolean },
  limit = 10,
): Promise<ReleaseCheckBoard> {
  const rounds = await db
    .select()
    .from(releaseCheckRound)
    .where(eq(releaseCheckRound.repository, repository))
    .orderBy(desc(releaseCheckRound.id))
    .limit(limit)
  const ids = rounds.map((round) => round.id)
  const journeys = ids.length
    ? await db
        .select()
        .from(releaseCheckJourney)
        .where(inArray(releaseCheckJourney.roundId, ids))
        .orderBy(asc(releaseCheckJourney.id))
    : []
  const findings = ids.length
    ? await db
        .select()
        .from(releaseCheckFinding)
        .where(inArray(releaseCheckFinding.roundId, ids))
        .orderBy(asc(releaseCheckFinding.id))
    : []
  const views = rounds.map((round): ReleaseCheckRoundView => ({
    id: round.id,
    tag: round.tag,
    sha: round.sha,
    mode: round.mode,
    state: round.state,
    skippedTags: round.skippedTags,
    startedAt: round.startedAt.toISOString(),
    endedAt: round.endedAt?.toISOString() ?? null,
    reason: round.reason,
    journeys: journeys
      .filter((j) => j.roundId === round.id)
      .map((j) => {
        const known = JOURNEYS.find((journey) => journey.key === j.journey)
        return {
          journey: j.journey,
          title: known?.title ?? j.journey,
          state: j.state,
          oracle: j.oracle,
          observed: j.observed,
          steps: [...(known?.steps ?? [])],
          evidence: evidenceView(j.evidence),
        }
      }),
    findings: findings
      .filter((f) => f.roundId === round.id)
      .map((f) => ({
        id: f.id,
        source: f.source,
        title: f.title,
        severity: f.severity,
        state: f.state,
        steps: f.steps,
        expected: f.expected,
        actual: f.actual,
        issueNumber: f.issueNumber,
        evidence: evidenceView(f.evidence),
        refusal:
          f.refusedPolicy === null
            ? null
            : { policy: f.refusedPolicy, reason: f.refusedReason ?? '' },
      })),
  }))
  return { repository, ...env, rounds: views }
}
