import { and, desc, eq, isNull, max, ne, or } from 'drizzle-orm'

import type { Database } from '../db'
import { agentRun, scorerLooptraceCalibration, scorerVerdict } from '../db/schema'
import { LoopTraceUnreached, type LoopTraceJudges } from '../trace/evaluators'

import type { CurrentJudge } from './calibration-store'
import {
  ASK_EVERY_MS,
  GROUND_TRUTH,
  OUTCOME_MAPPING,
  calibrationPeriod,
  judgeLabelsOf,
  type LoopTraceAnswer,
} from './looptrace-calibration'
import { SCORERS, type Scorer, type ScorerKey } from './scorers'

/** The reads and writes of a judge's calibration in LoopTrace (#1670); what they mean is decided in `looptrace-calibration.ts`. */

export type LoopTraceRow = typeof scorerLooptraceCalibration.$inferSelect

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The end of the last pass a verdict of another judge of the scorer was given on, if any. */
async function otherJudgeLastAt(
  db: Database,
  scorer: ScorerKey,
  judge: { judgeModel: string; fingerprint: string },
): Promise<Date | undefined> {
  const [row] = await db
    .select({ at: max(agentRun.at) })
    .from(scorerVerdict)
    .innerJoin(agentRun, eq(agentRun.id, scorerVerdict.runId))
    .where(
      and(
        eq(scorerVerdict.scorer, scorer),
        or(
          ne(scorerVerdict.judgeModel, judge.judgeModel),
          isNull(scorerVerdict.fingerprint),
          ne(scorerVerdict.fingerprint, judge.fingerprint),
        ),
      ),
    )
  return row?.at ?? undefined
}

/** Why the evaluator LoopTrace answered with is not the one the factory keeps, or undefined when it is. */
function notOurs(evaluator: { kind: string; enabled: boolean; autoEnabled?: boolean }) {
  if (evaluator.kind !== 'rule') return `its kind is ${evaluator.kind}, not rule`
  if (evaluator.autoEnabled === true) return 'it runs on its own (autoEnabled)'
  if (evaluator.enabled) return 'it is enabled'
  return undefined
}

async function askOne(
  deps: { db: Database; looptrace: LoopTraceJudges; now: Date },
  scorer: Scorer,
  judge: { judgeModel: string; fingerprint: string },
) {
  const period = calibrationPeriod(deps.now, await otherJudgeLastAt(deps.db, scorer.key, judge))
  const base = {
    scorer: scorer.key,
    ...judge,
    fromAt: period.from,
    toAt: period.to,
    createdAt: deps.now,
  }
  try {
    const evaluator = await deps.looptrace.evaluator(scorer.key)
    const refused = notOurs(evaluator)
    if (refused) {
      // Its verdicts may not all be the judge's: LoopTrace's figures would not be this judge's.
      await deps.db.insert(scorerLooptraceCalibration).values({
        ...base,
        outcome: 'refused',
        evaluatorId: evaluator.id,
        reason: `the LoopTrace evaluator ${scorer.key} is not the one the factory keeps: ${refused}`,
      })
      return
    }
    const answer = await deps.looptrace.calibrate(evaluator.id, {
      from: period.from.toISOString(),
      to: period.to.toISOString(),
      groundTruth: { ...GROUND_TRUTH },
      mapping: { pass: [...OUTCOME_MAPPING.pass], fail: [...OUTCOME_MAPPING.fail] },
      judgeLabels: judgeLabelsOf(scorer),
    })
    await deps.db.insert(scorerLooptraceCalibration).values({
      ...base,
      outcome: 'answered',
      reason: answer.truncated ? 'LoopTrace read only the first verdicts of the period' : '',
      evaluatorId: evaluator.id,
      looptraceId: answer.id,
      judgeModelSeen: answer.judgeModel,
      promptHashSeen: answer.promptHash,
      n: answer.n,
      abstained: answer.abstained,
      agreement: answer.agreement,
      kappa: answer.kappa,
      kappaStandardError: answer.kappaStandardError,
      falsePassRate: answer.falsePassRate,
      abstentionRate: answer.abstentionRate,
      truncated: answer.truncated,
    })
  } catch (error) {
    if (!(error instanceof LoopTraceUnreached)) throw error
    const reason = message(error).slice(0, 600)
    console.error(
      JSON.stringify({ event: 'looptrace_calibration_unreached', scorer: scorer.key, reason }),
    )
    await deps.db
      .insert(scorerLooptraceCalibration)
      .values({ ...base, outcome: 'unreached', reason })
  }
}

/**
 * Asks LoopTrace for the calibration of each scorer's judge as it is now, at most once every `ASK_EVERY_MS` for
 * the same judge, and keeps every answer, and every request that got none with why.
 */
export async function askLoopTrace(deps: {
  db: Database
  looptrace: LoopTraceJudges
  now: Date
  current: CurrentJudge
}): Promise<void> {
  for (const scorer of SCORERS) {
    const judge = deps.current(scorer.key)
    const [last] = await deps.db
      .select({ createdAt: scorerLooptraceCalibration.createdAt })
      .from(scorerLooptraceCalibration)
      .where(forJudge(scorer.key, judge))
      .orderBy(desc(scorerLooptraceCalibration.id))
      .limit(1)
    if (last && deps.now.getTime() - last.createdAt.getTime() < ASK_EVERY_MS) continue
    await askOne(deps, scorer, judge)
  }
}

const forJudge = (scorer: ScorerKey, judge: { judgeModel: string; fingerprint: string }) =>
  and(
    eq(scorerLooptraceCalibration.scorer, scorer),
    eq(scorerLooptraceCalibration.judgeModel, judge.judgeModel),
    eq(scorerLooptraceCalibration.fingerprint, judge.fingerprint),
  )

/** How far back the requests read for a scorer go: a day of hourly requests and then some. */
const RECENT = 50

export type LoopTraceStanding = {
  /** The answer that decides: the newest one LoopTrace gave this judge, or the newest request when it gave none. */
  deciding: LoopTraceRow
  /** The newest request, which may be one LoopTrace did not answer after an answer that still decides. */
  newest: LoopTraceRow
}

/**
 * For each scorer, where its judge as it is now stands in LoopTrace. A request LoopTrace did not answer never
 * replaces an answer it gave the same judge, so a LoopTrace that goes down keeps its last word.
 */
export async function loopTraceStandings(
  db: Database,
  current: CurrentJudge,
): Promise<Map<ScorerKey, LoopTraceStanding>> {
  const out = new Map<ScorerKey, LoopTraceStanding>()
  for (const scorer of SCORERS) {
    const rows = await db
      .select()
      .from(scorerLooptraceCalibration)
      .where(forJudge(scorer.key, current(scorer.key)))
      .orderBy(desc(scorerLooptraceCalibration.id))
      .limit(RECENT)
    const newest = rows[0]
    if (!newest) continue
    out.set(scorer.key, {
      deciding: rows.find((row) => row.outcome !== 'unreached') ?? newest,
      newest,
    })
  }
  return out
}

/** A stored request as the pure decision reads it. */
export const answerOf = (row: LoopTraceRow): LoopTraceAnswer => ({
  outcome: row.outcome,
  reason: row.reason,
  judgeModelSeen: row.judgeModelSeen,
  promptHashSeen: row.promptHashSeen,
  n: row.n,
  abstained: row.abstained,
  agreement: row.agreement,
  kappa: row.kappa,
  falsePassRate: row.falsePassRate,
  abstentionRate: row.abstentionRate,
})
