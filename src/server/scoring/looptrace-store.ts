import { and, desc, eq, gte, isNull, notLike, or, type SQL } from 'drizzle-orm'

import type { Database } from '../db'
import { scorerLooptraceCalibration } from '../db/schema'
import {
  judgeEvaluatorName,
  LoopTraceUnreached,
  nativeEvaluatorName,
  type EvaluatorAnswer,
  type JudgeIdentity,
  type LoopTraceJudges,
  type NativeEvaluatorInput,
} from '../trace/evaluators'

import type { CurrentJudge } from './calibration-store'
import { nativeEvaluatorOf } from './decisions'
import {
  ASK_EVERY_MS,
  LOOPTRACE_ALONE_DAYS,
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

/**
 * Why the native evaluator LoopTrace answered with (#1744) is not the one the factory asked for, or undefined when
 * it is. It runs on its own by design, so only its name and kind are held to.
 */
export function nativeNotOurs(evaluator: { name: string; kind: string }, name: string) {
  if (evaluator.name !== name) return `LoopTrace answered with the evaluator ${evaluator.name}`
  if (evaluator.kind !== 'decisions') return `its kind is ${evaluator.kind}, not decisions`
  return undefined
}

/**
 * An evaluator whose calibration a pass asks for: the exported one, which holds the verdicts the factory sends and
 * decides whether a scorer files, and, for a judge on Decisions, the native one LoopTrace runs by itself (#1744),
 * which is only measured.
 */
export type EvaluatorToAsk =
  { kind: 'exported'; name: string } | { kind: 'native'; name: string; input: NativeEvaluatorInput }

/**
 * The evaluators asked for a scorer's judge as it is now, at its sample (a whole percentage); the native one only
 * with a key variable for it (`judgeKeyEnv`).
 */
export function evaluatorsToAsk(
  scorer: Scorer,
  judge: JudgeIdentity,
  sample: number,
  apiKeyEnv: string | undefined,
): EvaluatorToAsk[] {
  const out: EvaluatorToAsk[] = [{ kind: 'exported', name: judgeEvaluatorName(scorer.key, judge) }]
  const input = nativeEvaluatorOf(scorer, judge, sample, apiKeyEnv)
  if (input) out.push({ kind: 'native', name: input.name, input })
  return out
}

async function askOne(
  deps: { db: Database; looptrace: LoopTraceJudges; now: Date },
  scorer: Scorer,
  judge: JudgeIdentity,
  asked: EvaluatorToAsk,
) {
  const name = asked.name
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
    const evaluator: EvaluatorAnswer =
      asked.kind === 'native'
        ? await deps.looptrace.nativeEvaluator(asked.input)
        : await deps.looptrace.evaluator(name)
    const refused =
      asked.kind === 'native' ? nativeNotOurs(evaluator, name) : notOurs(evaluator, name)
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
 * Asks LoopTrace for the calibration of each scorer's judge as it is now, of the judge's own evaluator and, for a
 * judge on Decisions with a key variable configured, of the native evaluator LoopTrace runs by itself (#1744), which
 * the pass creates or puts back first. Each evaluator is asked at most once every `ASK_EVERY_MS`, and every answer is kept, and every request
 * that got none with why, under the evaluator's own name.
 */
export async function askLoopTrace(deps: {
  db: Database
  looptrace: LoopTraceJudges
  now: Date
  current: CurrentJudge
  /** The share of passes each scorer judges, a percentage: the native evaluator's sample. */
  rate: (scorer: ScorerKey) => number
}): Promise<void> {
  for (const scorer of SCORERS) {
    const judge = deps.current(scorer.key)
    for (const asked of evaluatorsToAsk(
      scorer,
      judge,
      deps.rate(scorer.key),
      deps.looptrace.judgeKeyEnv,
    )) {
      const [last] = await deps.db
        .select({ createdAt: scorerLooptraceCalibration.createdAt })
        .from(scorerLooptraceCalibration)
        .where(
          and(
            forJudge(scorer.key, judge),
            eq(scorerLooptraceCalibration.evaluatorName, asked.name),
          ),
        )
        .orderBy(desc(scorerLooptraceCalibration.id))
        .limit(1)
      if (last && deps.now.getTime() - last.createdAt.getTime() < ASK_EVERY_MS) continue
      await askOne(deps, scorer, judge, asked)
    }
  }
}

/**
 * Records why the verdicts of a native evaluator could not be read (#1745) as a request LoopTrace did not answer,
 * under the evaluator's own name: the scorer's passes stay with the factory's judge until it answers again.
 */
export async function recordNativeUnread(
  db: Database,
  read: {
    scorer: ScorerKey
    judge: JudgeIdentity
    evaluatorName: string
    period: { from: Date; to: Date }
    reason: string
    now: Date
  },
): Promise<void> {
  const reason = read.reason.slice(0, 600)
  console.error(
    JSON.stringify({
      event: 'looptrace_evaluations_unreached',
      scorer: read.scorer,
      evaluator: read.evaluatorName,
      reason,
    }),
  )
  await db.insert(scorerLooptraceCalibration).values({
    scorer: read.scorer,
    ...read.judge,
    evaluatorName: read.evaluatorName,
    fromAt: read.period.from,
    toAt: read.period.to,
    createdAt: read.now,
    outcome: 'unreached',
    reason,
  })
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

/** A native evaluator's name, as a LIKE pattern: `_` is a wildcard there, so it is escaped. */
const NATIVE_PATTERN = '%\\_native\\_%'

async function standings(
  db: Database,
  current: CurrentJudge,
  which: (scorer: ScorerKey, judge: JudgeIdentity) => SQL | undefined,
): Promise<Map<ScorerKey, LoopTraceStanding>> {
  const out = new Map<ScorerKey, LoopTraceStanding>()
  for (const scorer of SCORERS) {
    const judge = current(scorer.key)
    const rows = await db
      .select()
      .from(scorerLooptraceCalibration)
      .where(and(forJudge(scorer.key, judge), which(scorer.key, judge)))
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

/**
 * For each scorer, where its judge as it is now stands in LoopTrace, by the evaluator that holds the verdicts the
 * factory sends: this one decides whether the scorer files. A request LoopTrace did not answer never replaces an
 * answer it gave the same judge, so a LoopTrace that goes down keeps its last word. A native evaluator's requests
 * (#1744) are never read here: they measure LoopTrace's own judge and file nothing.
 */
export const loopTraceStandings = (db: Database, current: CurrentJudge) =>
  standings(db, current, () =>
    or(
      isNull(scorerLooptraceCalibration.evaluatorName),
      notLike(scorerLooptraceCalibration.evaluatorName, NATIVE_PATTERN),
    ),
  )

/** For each scorer, where the native evaluator of its judge as it is now stands in LoopTrace (#1744), to show only. */
export const nativeStandings = (db: Database, current: CurrentJudge) =>
  standings(db, current, (scorer, judge) =>
    eq(scorerLooptraceCalibration.evaluatorName, nativeEvaluatorName(scorer, judge)),
  )

/**
 * For each scorer, when LoopTrace answered for the native evaluator of its judge as it is now over the last
 * `LOOPTRACE_ALONE_DAYS` days (#1746): `answeredStreak` reads them to tell whether its factory calibration still counts.
 */
export async function answeredDays(
  db: Database,
  current: CurrentJudge,
  now: Date,
): Promise<Map<ScorerKey, Date[]>> {
  const since = new Date(now.getTime() - LOOPTRACE_ALONE_DAYS * 86_400_000)
  const out = new Map<ScorerKey, Date[]>()
  for (const scorer of SCORERS) {
    const judge = current(scorer.key)
    const rows = await db
      .select({ createdAt: scorerLooptraceCalibration.createdAt })
      .from(scorerLooptraceCalibration)
      .where(
        and(
          forJudge(scorer.key, judge),
          eq(scorerLooptraceCalibration.evaluatorName, nativeEvaluatorName(scorer.key, judge)),
          eq(scorerLooptraceCalibration.outcome, 'answered'),
          gte(scorerLooptraceCalibration.createdAt, since),
        ),
      )
    if (rows.length > 0)
      out.set(
        scorer.key,
        rows.map((row) => row.createdAt),
      )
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
