import { asc, desc, eq, inArray } from 'drizzle-orm'

import type { DogfoodBoard, DogfoodRoundView } from '../../shared/panel'
import type { Database } from '../db'
import { dogfoodFinding, dogfoodJourney, dogfoodRound } from '../db/schema'
import { evidenceView } from '../dogfood/evidence'
import { JOURNEYS } from '../dogfood/journeys'

/**
 * The dogfooding board: the newest rounds of `repository`, each with its journeys in the order they
 * were planned and its findings in the order they were seen. It reads and changes nothing.
 */
export async function dogfoodBoard(
  db: Database,
  repository: string,
  env: { mode: DogfoodBoard['mode']; staging: boolean },
  limit = 10,
): Promise<DogfoodBoard> {
  const rounds = await db
    .select()
    .from(dogfoodRound)
    .where(eq(dogfoodRound.repository, repository))
    .orderBy(desc(dogfoodRound.id))
    .limit(limit)
  const ids = rounds.map((round) => round.id)
  const journeys = ids.length
    ? await db
        .select()
        .from(dogfoodJourney)
        .where(inArray(dogfoodJourney.roundId, ids))
        .orderBy(asc(dogfoodJourney.id))
    : []
  const findings = ids.length
    ? await db
        .select()
        .from(dogfoodFinding)
        .where(inArray(dogfoodFinding.roundId, ids))
        .orderBy(asc(dogfoodFinding.id))
    : []
  const views = rounds.map((round): DogfoodRoundView => ({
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
      })),
  }))
  return { repository, ...env, rounds: views }
}
