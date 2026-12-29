import { and, desc, eq } from 'drizzle-orm'

import type { Database } from '../db'
import { scorerLooptraceCalibration } from '../db/schema'
import {
  judgeEvaluatorName,
  LoopTraceUnreached,
  type JudgeIdentity,
  type LoopTraceJudges,
} from '../trace/evaluators'

import type { CurrentJudge } from './calibration-store'
import {
  ASK_EVERY_MS,
  calibrationAsk,
  calibrationPeriod,
  type LoopTraceAnswer,
} from './looptrace-calibration'
import { SCORERS, type Scorer, type ScorerKey } from './scorers'

/** The reads and writes of a judge's calibration in LoopTrace (#1670); what they mean is decided in `looptrace-calibration.ts`. */

export type LoopTraceRow = typeof scorerLooptraceCalibration.$inferSelect

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Why the evaluator LoopTrace answered with is not the one the factory keeps, or undefined when it is. */
function notOurs(
  evaluator: { name: string; kind: string; enabled: boolean; autoEnabled?: boolean },
  name: string,
) {
  if (evaluator.name !== name) return `LoopTrace answered with the evaluator ${evaluator.name}`
  if (evaluator.kind !== 'rule') return `its kind is ${evaluator.kind}, not rule`
  if (evaluator.autoEnabled === true) return 'it runs on its own (autoEnabled)'
  if (evaluator.enabled) return 'it is enabled'
  return undefined
}

async function askOne(
  deps: { db: Database; looptrace: LoopTraceJudges; now: Date },
  scorer: Scorer,
  judge: JudgeIdentity,
) {
  const name = judgeEvaluatorName(scorer.key, judge)
  const period = calibrationPeriod(deps.now)
  const base = {
    scorer: scorer.key,
    ...judge,
    evaluatorName: name,
    fromAt: period.from,
    toAt: period.to,
    createdAt: deps.now,
  }
  try {
    const evaluator = await deps.looptrace.evaluator(name)
    const refused = notOurs(evaluator, name)
    if (refused) {
      // Its verdicts may not all be the judge's: LoopTrace's figures would not be this judge's.
      await deps.db.insert(scorerLooptraceCalibration).values({
        ...base,
        outcome: 'refused',
        evaluatorId: evaluator.id,
        reason: `the LoopTrace evaluator ${name} is not the one the factory keeps: ${refused}`,
      })
      return
    }
    const answer = await deps.looptrace.calibrate(evaluator.id, calibrationAsk(scorer, period))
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
      JSON.stringify({
        event: 'looptrace_calibration_unreached',
        scorer: scorer.key,
        evaluator: name,
        reason,
      }),
    )
    await deps.db
      .insert(scorerLooptraceCalibration)
      .values({ ...base, outcome: 'unreached', reason })
  }
}

/**
 * Asks LoopTrace for the calibration of each scorer's judge as it is now, of the judge's own evaluator, at most once
 * every `ASK_EVERY_MS` for that evaluator, and keeps every answer, and every request that got none with why.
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
      .where(
        and(
          forJudge(scorer.key, judge),
          eq(scorerLooptraceCalibration.evaluatorName, judgeEvaluatorName(scorer.key, judge)),
        ),
      )
      .orderBy(desc(scorerLooptraceCalibration.id))
      .limit(1)
    if (last && deps.now.getTime() - last.createdAt.getTime() < ASK_EVERY_MS) continue
    await askOne(deps, scorer, judge)
  }
}

const forJudge = (scorer: ScorerKey, judge: JudgeIdentity) =>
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
  evaluatorName: row.evaluatorName,
  judgeModelSeen: row.judgeModelSeen,
  promptHashSeen: row.promptHashSeen,
  n: row.n,
  abstained: row.abstained,
  agreement: row.agreement,
  kappa: row.kappa,
  falsePassRate: row.falsePassRate,
  abstentionRate: row.abstentionRate,
})
