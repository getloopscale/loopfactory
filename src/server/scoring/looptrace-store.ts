import { and, asc, desc, eq, gte, inArray, isNull, lte, notLike, or, type SQL } from 'drizzle-orm'

import type { Database } from '../db'
import {
  agentRun,
  scorerCalibrationLabel,
  scorerLooptraceCalibration,
  scorerLooptraceRun,
} from '../db/schema'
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
  judgeLabelsOf,
  type LoopTraceAnswer,
} from './looptrace-calibration'
import { runNativeOnce, type NativeRun, type NativeRunStore } from './looptrace-run'
import {
  MODEL_SCORERS,
  RETIRED_SCORERS,
  SCORERS,
  judgedByModel,
  type Scorer,
  type ScorerKey,
} from './scorers'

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

/**
 * Whether an evaluator gets its one run over the passes that already have a truth (#1754): only a native evaluator
 * LoopTrace answered as the one the factory asked for. The exported one holds the factory's verdicts and never runs,
 * and a refused one may not be the judge's, so the factory would pay for verdicts it cannot read as the judge's.
 */
export const runsOnce = (asked: EvaluatorToAsk, refused: string | undefined): boolean =>
  asked.kind === 'native' && refused === undefined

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
    destination: deps.looptrace.destination,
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
    if (runsOnce(asked, refused)) {
      // The first time under this name, LoopTrace judges the passes that already have a truth (#1754).
      await runNativeOnce(
        { store: dbNativeRunStore(deps.db), looptrace: deps.looptrace, now: deps.now },
        scorer,
        judge,
        { id: evaluator.id, name },
      )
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
 * the pass creates or puts back first. Each evaluator is asked at most once every `ASK_EVERY_MS` of the same LoopTrace:
 * a request to another one holds nothing back, so a move to another LoopTrace asks there on its first pass (#1884).
 * Every answer is kept, and every request that got none with why, under the evaluator's own name and its LoopTrace.
 */
export async function askLoopTrace(deps: {
  db: Database
  looptrace: LoopTraceJudges
  now: Date
  current: CurrentJudge
  /** The share of passes each scorer judges, a percentage: the native evaluator's sample. */
  rate: (scorer: ScorerKey) => number
}): Promise<void> {
  // Only a scorer a model judges has an evaluator: one computed from history (#1947) sends LoopTrace none.
  for (const scorer of MODEL_SCORERS) {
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
            forJudge(scorer.key, judge, deps.looptrace.destination),
            eq(scorerLooptraceCalibration.evaluatorName, asked.name),
          ),
        )
        .orderBy(desc(scorerLooptraceCalibration.id))
        .limit(1)
      if (last && deps.now.getTime() - last.createdAt.getTime() < ASK_EVERY_MS) continue
      await askOne(deps, scorer, judge, asked)
    }
  }
  await retirePastNatives(deps)
}

/** The scorers no model judges any more: retired ones and those computed from history (#1947). */
const UNJUDGED_KEYS: readonly string[] = [
  ...RETIRED_SCORERS,
  ...SCORERS.filter((s) => !judgedByModel(s)).map((s) => s.key),
]

/**
 * The evaluators that still run on their own and should not (#1885, #1947): a `decisions` evaluator named
 * `<scorer>_native_<hash>` for a scorer whose current judge's native evaluator is another one, or that has none,
 * and any evaluator of a scorer no model judges any more (`<scorer>_<hash>` or `<scorer>_native_<hash>` of a
 * retired scorer or one computed from history). LoopTrace queues a job for every evaluator that runs on its own,
 * so each of these still spends the key.
 */
export function pastNativeEvaluators(
  listed: readonly EvaluatorAnswer[],
  currentNative: (scorer: ScorerKey) => string | undefined,
): EvaluatorAnswer[] {
  return listed.filter((evaluator) => {
    if (evaluator.autoEnabled !== true) return false
    if (
      UNJUDGED_KEYS.some((key) => new RegExp(`^${key}_(native_)?[0-9a-f]{8}$`).test(evaluator.name))
    ) {
      return true
    }
    if (evaluator.kind !== 'decisions') return false
    const scorer = MODEL_SCORERS.find((s) =>
      new RegExp(`^${s.key}_native_[0-9a-f]{8}$`).test(evaluator.name),
    )
    return scorer !== undefined && evaluator.name !== currentNative(scorer.key)
  })
}

/**
 * Stops the native evaluators of past judges from running on their own (#1885), so LoopTrace holds one per scorer
 * that does: the current judge's. Each stays, with its verdicts, and is never deleted. A LoopTrace that does not
 * answer is logged and the pass goes on: the next one tries again.
 */
async function retirePastNatives(deps: {
  looptrace: LoopTraceJudges
  current: CurrentJudge
  rate: (scorer: ScorerKey) => number
}): Promise<void> {
  const current = new Map(
    MODEL_SCORERS.map((scorer) => [
      scorer.key,
      evaluatorsToAsk(
        scorer,
        deps.current(scorer.key),
        deps.rate(scorer.key),
        deps.looptrace.judgeKeyEnv,
      ).find((asked) => asked.kind === 'native')?.name,
    ]),
  )
  const currentNative = (key: ScorerKey) => current.get(key)
  const logged = (evaluator: string | undefined, error: unknown) => {
    if (!(error instanceof LoopTraceUnreached)) throw error
    console.error(
      JSON.stringify({
        event: 'looptrace_native_retire_unreached',
        evaluator,
        reason: message(error).slice(0, 600),
      }),
    )
  }
  let listed: EvaluatorAnswer[]
  try {
    listed = await deps.looptrace.listEvaluators()
  } catch (error) {
    logged(undefined, error)
    return
  }
  for (const past of pastNativeEvaluators(listed, currentNative)) {
    try {
      await deps.looptrace.stopAutoRun(past.id)
    } catch (error) {
      logged(past.name, error)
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
    /** The LoopTrace that was asked (`LoopTraceJudges.destination`). */
    destination: string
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
    destination: read.destination,
    fromAt: read.period.from,
    toAt: read.period.to,
    createdAt: read.now,
    outcome: 'unreached',
    reason,
  })
}

/**
 * The requests for a scorer's judge made to one LoopTrace (#1884): a request to another one, or one recorded before
 * the destination was kept, neither holds back nor decides anything here.
 */
const forJudge = (scorer: ScorerKey, judge: JudgeIdentity, destination: string) =>
  and(
    eq(scorerLooptraceCalibration.scorer, scorer),
    eq(scorerLooptraceCalibration.judgeModel, judge.judgeModel),
    eq(scorerLooptraceCalibration.fingerprint, judge.fingerprint),
    eq(scorerLooptraceCalibration.destination, destination),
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
  destination: string,
  which: (scorer: ScorerKey, judge: JudgeIdentity) => SQL | undefined,
): Promise<Map<ScorerKey, LoopTraceStanding>> {
  const out = new Map<ScorerKey, LoopTraceStanding>()
  for (const scorer of MODEL_SCORERS) {
    const judge = current(scorer.key)
    const rows = await db
      .select()
      .from(scorerLooptraceCalibration)
      .where(and(forJudge(scorer.key, judge, destination), which(scorer.key, judge)))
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
 * (#1744) are never read here: they measure LoopTrace's own judge and file nothing. Only the requests made to
 * `destination`, the LoopTrace the factory is on, are read: an answer from another one never decides (#1884).
 */
export const loopTraceStandings = (db: Database, current: CurrentJudge, destination: string) =>
  standings(db, current, destination, () =>
    or(
      isNull(scorerLooptraceCalibration.evaluatorName),
      notLike(scorerLooptraceCalibration.evaluatorName, NATIVE_PATTERN),
    ),
  )

/**
 * For each scorer, where the native evaluator of its judge as it is now stands in the LoopTrace at `destination`
 * (#1744, #1884).
 */
export const nativeStandings = (db: Database, current: CurrentJudge, destination: string) =>
  standings(db, current, destination, (scorer, judge) =>
    eq(scorerLooptraceCalibration.evaluatorName, nativeEvaluatorName(scorer, judge)),
  )

/** The runs of native evaluators (#1754) on the factory's database, one row per evaluator name. */
export function dbNativeRunStore(db: Database): NativeRunStore {
  return {
    async truthPasses(scorer, period) {
      const labels = judgeLabelsOf(scorer)
      const pairable = [...labels.pass, ...labels.fail]
      if (pairable.length === 0 || scorer.roles.length === 0) return []
      const rows = await db
        .select({ runId: agentRun.id })
        .from(scorerCalibrationLabel)
        .innerJoin(agentRun, eq(agentRun.id, scorerCalibrationLabel.runId))
        .where(
          and(
            eq(scorerCalibrationLabel.source, 'outcome'),
            eq(scorerCalibrationLabel.scorer, scorer.key),
            inArray(scorerCalibrationLabel.label, pairable),
            inArray(agentRun.role, [
              ...scorer.roles,
            ] as (typeof agentRun.role.enumValues)[number][]),
            gte(agentRun.at, period.from),
            lte(agentRun.at, period.to),
          ),
        )
        .orderBy(asc(agentRun.id))
      return rows.map((r) => r.runId)
    },
    async get(evaluatorName) {
      const [row] = await db
        .select()
        .from(scorerLooptraceRun)
        .where(eq(scorerLooptraceRun.evaluatorName, evaluatorName))
      return row ? runOf(row) : undefined
    },
    async claim(run) {
      const claimed = await db
        .insert(scorerLooptraceRun)
        .values(run)
        .onConflictDoNothing({ target: scorerLooptraceRun.evaluatorName })
        .returning({ id: scorerLooptraceRun.id })
      return claimed.length > 0
    },
    async update(evaluatorName, patch) {
      await db
        .update(scorerLooptraceRun)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(scorerLooptraceRun.evaluatorName, evaluatorName))
    },
  }
}

const runOf = (row: typeof scorerLooptraceRun.$inferSelect): NativeRun => ({
  scorer: row.scorer,
  judgeModel: row.judgeModel,
  fingerprint: row.fingerprint,
  evaluatorName: row.evaluatorName,
  evaluatorId: row.evaluatorId,
  state: row.state,
  reason: row.reason,
  fromAt: row.fromAt,
  toAt: row.toAt,
  throughRunId: row.throughRunId,
  asked: row.asked,
  jobId: row.jobId,
  total: row.total,
  written: row.written,
  skipped: row.skipped,
  truncated: row.truncated,
  retryAt: row.retryAt,
})

/**
 * For each native evaluator name, where its one run stands (#1754): no entry when it never ran, `asked`, `running`
 * or `deferred` while it runs, `ran` with what LoopTrace judged once done.
 */
export async function nativeRuns(db: Database): Promise<Map<string, NativeRun>> {
  const rows = await db.select().from(scorerLooptraceRun)
  return new Map(rows.map((row) => [row.evaluatorName, runOf(row)]))
}

/**
 * For each scorer, when the LoopTrace at `destination` answered for the native evaluator of its judge as it is now
 * over the last `LOOPTRACE_ALONE_DAYS` days (#1746, #1884): `answeredStreak` reads them to tell whether its factory
 * calibration still counts.
 */
export async function answeredDays(
  db: Database,
  current: CurrentJudge,
  now: Date,
  destination: string,
): Promise<Map<ScorerKey, Date[]>> {
  const since = new Date(now.getTime() - LOOPTRACE_ALONE_DAYS * 86_400_000)
  const out = new Map<ScorerKey, Date[]>()
  for (const scorer of MODEL_SCORERS) {
    const judge = current(scorer.key)
    const rows = await db
      .select({ createdAt: scorerLooptraceCalibration.createdAt })
      .from(scorerLooptraceCalibration)
      .where(
        and(
          forJudge(scorer.key, judge, destination),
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
