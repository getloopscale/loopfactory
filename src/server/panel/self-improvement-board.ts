import { desc, eq, gte } from 'drizzle-orm'

import type {
  CalibrationRunView,
  ImprovementProposalView,
  LoopTraceCalibrationView,
  LoopTraceScoresView,
  ScorerCalibrationView,
  ScorerDay,
  ScorerRateView,
  ScorerRuleView,
  ScorerVerdictView,
  ScoringFunnel,
  SelfImprovementBoard,
} from '../../shared/panel'
import type { Database } from '../db'
import { agentRun, improvementProposal, scorerBackfill, scorerVerdict, task } from '../db/schema'
import { calibrationStatus } from '../scoring/calibration'
import {
  labelCounts,
  latestCalibrations,
  runningCalibrations,
  type LatestCalibration,
} from '../scoring/calibration-store'
import {
  FAILURES_AGE_MS,
  FAILURES_DUE,
  FAILURES_MIN,
  JUDGE_WINDOW_MS,
  PASSES_PER_HOUR,
  PER_PASS,
  SETTLE_MS,
  pairKey,
  pairsToJudge,
  type JudgeablePass,
} from '../scoring/decide'
import { RATE_WINDOW_MS, judgeable } from '../scoring/facts'
import {
  ABSTENTION_MAX,
  KAPPA_MIN,
  LOOPTRACE_ALONE_DAYS,
  MIN_PAIRS,
  answeredStreak,
  judgedByLoopTrace,
  loopTraceStatus,
} from '../scoring/looptrace-calibration'
import {
  answerOf,
  answeredDays,
  loopTraceStandings,
  nativeStandings,
  type LoopTraceStanding,
} from '../scoring/looptrace-store'
import { traceDestination, type TraceEnv } from '../trace/contract'
import {
  judgeEvaluatorName,
  loopTraceJudges,
  nativeEvaluatorName,
  type ScoreRange,
  type ScoresAnswer,
} from '../trace/evaluators'
import { instructionsFingerprint } from '../scoring/judge'
import {
  MODEL_SCORERS,
  PASSING_SCORE,
  SCORERS,
  failed,
  judgedByModel,
  scorerOf,
  type Scorer,
  type ScorerKey,
} from '../scoring/scorers'
import { modelOf, rateOf, type Settings } from '../scoring/settings'

const DAY_MS = 24 * 60 * 60_000
/** How many days the trend of a scorer shows. */
export const TREND_DAYS = 14

/** How one scorer is set, as the rule of that scorer carries it. */
function settingOf(settings: Settings, key: string) {
  const own = settings.scorers.find((s) => s.scorer === key)
  if (!own) throw new Error(`no setting for the scorer ${key}`)
  return {
    enabled: own.enabled,
    sample: own.sample,
    model: own.model,
    modelChosen: own.modelChosen,
    defaultModel: own.defaultModel,
  }
}

const titleOf = (scorer: string) => scorerOf(scorer)?.title ?? scorer

type Counted = Pick<
  typeof scorerVerdict.$inferSelect,
  'scorer' | 'role' | 'judged' | 'failed' | 'proposalId' | 'label' | 'costUsd' | 'createdAt'
>

const dayOf = (at: Date) => at.toISOString().slice(0, 10)

/** The last `TREND_DAYS` days up to `now`, oldest first, each with what was judged on it. */
function daysOf(verdicts: readonly Counted[], now: Date): ScorerDay[] {
  const days = Array.from({ length: TREND_DAYS }, (_, i) =>
    dayOf(new Date(now.getTime() - (TREND_DAYS - 1 - i) * DAY_MS)),
  )
  return days.map((day) => {
    const judged = verdicts.filter((v) => v.judged && dayOf(v.createdAt) === day)
    return { day, judged: judged.length, passed: judged.filter((v) => !v.failed).length }
  })
}

/** One row per scorer and role it judges, in the scorers' own order, with zeros where nothing was judged. */
export function ratesOf(verdicts: readonly Counted[], now: Date): ScorerRateView[] {
  return SCORERS.flatMap((scorer) =>
    scorer.roles.map((role): ScorerRateView => {
      const own = verdicts.filter((v) => v.scorer === scorer.key && v.role === role)
      const judged = own.filter((v) => v.judged)
      const failures = judged.filter((v) => v.failed)
      return {
        scorer: scorer.key,
        title: scorer.title,
        role,
        judged: judged.length,
        passed: judged.length - failures.length,
        failed: failures.length,
        unclear: own.length - judged.length,
        waiting: failures.filter((v) => v.proposalId === null).length,
        costUsd: own.reduce((sum, v) => sum + (v.costUsd ?? 0), 0),
        labels: scorer.labels.map((label) => ({
          label: label.value,
          score: label.score,
          judged: label.judged,
          count: own.filter((v) => v.label === label.value).length,
        })),
        days: daysOf(own, now),
      }
    }),
  )
}

/** The scorers as the page explains them, each with how the owner set it. */
export const rulesOf = (settings: Settings): ScorerRuleView[] =>
  SCORERS.map((scorer) => ({
    ...settingOf(settings, scorer.key),
    scorer: scorer.key,
    title: scorer.title,
    roles: [...scorer.roles],
    needsIssue: scorer.needsIssue,
    computed: !judgedByModel(scorer),
    labels: scorer.labels.map((label) => ({
      label: label.value,
      score: label.score,
      judged: label.judged,
      passes: label.judged && !failed(label),
    })),
  }))

/** How far the passes of the judging window got: every pair, the sampled ones, and the ones with a verdict. */
export function funnelOf(
  passes: readonly JudgeablePass[],
  judged: ReadonlySet<string>,
  rate: (scorer: ScorerKey) => number,
  scorers: readonly Scorer[] = SCORERS,
): ScoringFunnel {
  const none = new Set<string>()
  const sampled = pairsToJudge(passes, scorers, none, rate)
  const done = sampled.filter((pair) => judged.has(pairKey(pair.runId, pair.scorer))).length
  return {
    // A task's first builder pass from before the window stands for the task only (#1236): it is no pass of it.
    passes: passes.filter((pass) => !pass.taskOnly).length,
    pairs: pairsToJudge(passes, scorers, none, () => 100).length,
    sampled: sampled.length,
    judged: done,
    pending: sampled.length - done,
  }
}

const runView = (run: LatestCalibration): CalibrationRunView => ({
  id: run.id,
  doneAt: run.doneAt.toISOString(),
  judgeModel: run.judgeModel,
  ...run.agreement,
  drawnFailing: run.drawnFailing,
  drawnPassing: run.drawnPassing,
})

/** A judge's standing in LoopTrace (#1670) as the page shows it: the answer that decides, and a later miss. */
export function loopTraceView(
  standing: LoopTraceStanding,
  falsePassMax: number,
  evaluatorName: string,
  options: { native?: boolean } = {},
): LoopTraceCalibrationView {
  const { deciding, newest } = standing
  return {
    status: loopTraceStatus(answerOf(deciding), falsePassMax, evaluatorName, options),
    at: deciding.createdAt.toISOString(),
    from: deciding.fromAt.toISOString(),
    to: deciding.toAt.toISOString(),
    n: deciding.n,
    abstained: deciding.abstained,
    agreement: deciding.agreement,
    kappa: deciding.kappa,
    kappaStandardError: deciding.kappaStandardError,
    falsePassRate: deciding.falsePassRate,
    abstentionRate: deciding.abstentionRate,
    reason: deciding.reason,
    unreached:
      newest.id !== deciding.id
        ? { at: newest.createdAt.toISOString(), reason: newest.reason }
        : null,
  }
}

/**
 * Each scorer's calibration (#1235): its last completed run, where it stands against the judge it has now and the
 * owner's threshold, how many passes a person labelled for it and whether a run waits, and its judge's
 * calibration in LoopTrace against the outcome (#1670).
 */
export function calibrationsOf(input: {
  latest: ReadonlyMap<string, LatestCalibration>
  labelled: ReadonlyMap<string, number>
  running: ReadonlySet<string>
  current: (scorer: ScorerKey) => { judgeModel: string; fingerprint: string }
  falsePassMax: number
  looptrace?: ReadonlyMap<string, LoopTraceStanding>
  /** The native evaluator LoopTrace runs by itself for each judge (#1744), shown beside the exported one. */
  native?: ReadonlyMap<string, LoopTraceStanding>
  /** When LoopTrace answered for each native evaluator over the last `LOOPTRACE_ALONE_DAYS` days (#1746). */
  answered?: ReadonlyMap<string, readonly Date[]>
  /** Each scorer's sample, a percentage; a scorer turned off is judged nowhere, and is shown as the factory's. */
  rate?: (scorer: ScorerKey) => number
  now?: Date
  scorers?: readonly Scorer[]
}): ScorerCalibrationView[] {
  // Only a scorer a model judges is calibrated (#1947): one computed from history has no row here.
  return (input.scorers ?? MODEL_SCORERS).map((scorer) => {
    const last = input.latest.get(scorer.key)
    const standing = input.looptrace?.get(scorer.key)
    const native = input.native?.get(scorer.key)
    const nativeName = nativeEvaluatorName(scorer.key, input.current(scorer.key))
    // Where the scorer is judged, decided as the cron decides it (#1746).
    const looptraceJudges = judgedByLoopTrace(
      scorer,
      native && answerOf(native.newest),
      input.falsePassMax,
      nativeName,
      input.rate?.(scorer.key) ?? 100,
    )
    return {
      scorer: scorer.key,
      title: scorer.title,
      status: calibrationStatus(last, input.current(scorer.key), input.falsePassMax),
      labelled: input.labelled.get(scorer.key) ?? 0,
      running: input.running.has(scorer.key),
      last: last ? runView(last) : null,
      looptrace: standing
        ? loopTraceView(
            standing,
            input.falsePassMax,
            judgeEvaluatorName(scorer.key, input.current(scorer.key)),
          )
        : null,
      looptraceNative: native
        ? loopTraceView(native, input.falsePassMax, nativeName, { native: true })
        : null,
      judgedBy: looptraceJudges ? 'looptrace' : 'factory',
      loopTraceDays: looptraceJudges
        ? answeredStreak(input.answered?.get(scorer.key) ?? [], input.now ?? new Date())
        : 0,
    }
  })
}

/** The range of LoopTrace's score series the page shows (#1893). */
export const LOOPTRACE_SCORES_RANGE = '7d' satisfies ScoreRange

/** Reads LoopTrace's score series over a range; undefined when the factory sends nothing to LoopTrace. */
export type ScoresReader = ((range: ScoreRange) => Promise<ScoresAnswer>) | undefined

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The reader of LoopTrace's score series the page uses: none when tracing is off, and one that fails with why when
 * the trace base is set wrong, so the page still renders and says so.
 */
export function loopTraceScoresReader(
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): ScoresReader {
  try {
    return loopTraceJudges(env, send)?.scores
  } catch (error) {
    const reason = reasonOf(error)
    return async () => {
      throw new Error(reason)
    }
  }
}

/**
 * Each scorer's score series in LoopTrace over the last 7 days (#1893): one read for every evaluator, and for each
 * scorer the points of its current judge's evaluator, oldest first. A read that fails marks every series `unknown`
 * with why, and never fails the page.
 */
export async function loopTraceScoresOf(input: {
  read: ScoresReader
  current: (scorer: ScorerKey) => { judgeModel: string; fingerprint: string }
  scorers?: readonly Scorer[]
}): Promise<LoopTraceScoresView[]> {
  const scorers = input.scorers ?? MODEL_SCORERS
  let answer: ScoresAnswer | undefined
  let reason: string | null = null
  if (input.read) {
    try {
      answer = await input.read(LOOPTRACE_SCORES_RANGE)
    } catch (error) {
      reason = reasonOf(error)
    }
  }
  return scorers.map((scorer): LoopTraceScoresView => {
    const evaluator = judgeEvaluatorName(scorer.key, input.current(scorer.key))
    if (!input.read)
      return { scorer: scorer.key, evaluator, state: 'off', reason: null, points: [] }
    if (!answer) return { scorer: scorer.key, evaluator, state: 'unknown', reason, points: [] }
    const points = answer.scores
      .filter((point) => point.name === evaluator)
      .sort((a, b) => a.periodStart.localeCompare(b.periodStart))
      .map((point) => ({
        periodStart: point.periodStart,
        samples: point.sampleCount,
        avgScore: point.avgScore ?? null,
        labels: { ...point.labels },
      }))
    return { scorer: scorer.key, evaluator, state: 'answered', reason: null, points }
  })
}

const resultOf = (row: {
  outcome: 'judged' | 'error'
  judged: boolean
  failed: boolean
}): ScorerVerdictView['result'] =>
  row.outcome === 'error' ? 'error' : !row.judged ? 'unclear' : row.failed ? 'failed' : 'passed'

/**
 * The self-improvement page (#1098, #1100): the verdicts of the last 30 days counted by scorer and role, how far
 * the passes of the judging window got, the newest verdicts and the newest proposals. It reads and changes nothing.
 */
export async function selfImprovementBoard(
  db: Database,
  set: {
    settings: Settings
    defaultModel: string
    repository: string
    /** LoopTrace's score series (#1893); left out, the page says the factory sends nothing to LoopTrace. */
    scores?: ScoresReader
  },
  now: Date = new Date(),
  limit = 200,
): Promise<SelfImprovementBoard> {
  const recent = await db
    .select({
      scorer: scorerVerdict.scorer,
      role: scorerVerdict.role,
      judged: scorerVerdict.judged,
      failed: scorerVerdict.failed,
      proposalId: scorerVerdict.proposalId,
      label: scorerVerdict.label,
      costUsd: scorerVerdict.costUsd,
      createdAt: scorerVerdict.createdAt,
    })
    .from(scorerVerdict)
    .where(gte(scorerVerdict.createdAt, new Date(now.getTime() - RATE_WINDOW_MS)))
  const proposals = await db
    .select()
    .from(improvementProposal)
    .orderBy(desc(improvementProposal.id))
    .limit(limit)
  const issueOf = new Map(proposals.map((p) => [p.id, p.issueNumber]))
  const newest = await db
    .select({
      id: scorerVerdict.id,
      scorer: scorerVerdict.scorer,
      role: scorerVerdict.role,
      outcome: scorerVerdict.outcome,
      judged: scorerVerdict.judged,
      failed: scorerVerdict.failed,
      label: scorerVerdict.label,
      score: scorerVerdict.score,
      reason: scorerVerdict.reason,
      cause: scorerVerdict.cause,
      taskId: scorerVerdict.taskId,
      proposalId: scorerVerdict.proposalId,
      costUsd: scorerVerdict.costUsd,
      createdAt: scorerVerdict.createdAt,
      repository: task.repository,
      issueNumber: task.issueNumber,
      harness: agentRun.harness,
      model: agentRun.model,
      durationMs: agentRun.durationMs,
      passCostUsd: agentRun.costUsd,
    })
    .from(scorerVerdict)
    .innerJoin(task, eq(task.id, scorerVerdict.taskId))
    .innerJoin(agentRun, eq(agentRun.id, scorerVerdict.runId))
    .orderBy(desc(scorerVerdict.id))
    .limit(limit)
  const window = await judgeable(db, now)
  const backfills = await db
    .select()
    .from(scorerBackfill)
    .orderBy(desc(scorerBackfill.id))
    .limit(20)
  const model = modelOf(set.settings, process.env)
  const current = (scorer: ScorerKey) => ({
    judgeModel: model(scorer),
    fingerprint: instructionsFingerprint(scorer, model(scorer)),
  })
  // Only what the LoopTrace the factory is on now answered is shown (#1884); nothing when tracing is off, or when its
  // base is one the cron refuses too.
  let destination: string | undefined
  try {
    destination = traceDestination(process.env)
  } catch {
    destination = undefined
  }
  const calibration = calibrationsOf({
    latest: await latestCalibrations(db),
    labelled: await labelCounts(db),
    running: await runningCalibrations(db),
    current,
    falsePassMax: set.settings.falsePassMax,
    looptrace: destination ? await loopTraceStandings(db, current, destination) : undefined,
    native: destination ? await nativeStandings(db, current, destination) : undefined,
    answered: destination ? await answeredDays(db, current, now, destination) : undefined,
    rate: rateOf(set.settings),
    now,
  })
  const looptraceScores = await loopTraceScoresOf({ read: set.scores, current })
  return {
    mode: set.settings.mode,
    defaultModel: set.defaultModel,
    repository: set.repository,
    limits: {
      due: FAILURES_DUE,
      min: FAILURES_MIN,
      ageDays: FAILURES_AGE_MS / DAY_MS,
      settleMinutes: SETTLE_MS / 60_000,
      windowDays: JUDGE_WINDOW_MS / DAY_MS,
      passingScore: PASSING_SCORE,
      perPass: PER_PASS,
      perHour: PER_PASS * PASSES_PER_HOUR,
    },
    funnel: funnelOf(window.passes, window.judged, rateOf(set.settings)),
    lastVerdictAt: newest[0]?.createdAt.toISOString() ?? null,
    rules: rulesOf(set.settings),
    rates: ratesOf(recent, now),
    verdicts: newest.map(
      ({
        proposalId,
        createdAt,
        label,
        outcome,
        judged,
        failed: bad,
        ...row
      }): ScorerVerdictView => ({
        ...row,
        title: titleOf(row.scorer),
        result: resultOf({ outcome, judged, failed: bad }),
        label: label ?? '',
        createdAt: createdAt.toISOString(),
        proposalIssue: proposalId === null ? null : (issueOf.get(proposalId) ?? null),
      }),
    ),
    proposals: proposals.map((p): ImprovementProposalView => ({
      id: p.id,
      scorer: p.scorer,
      title: titleOf(p.scorer),
      role: p.role,
      mode: p.mode,
      outcome: p.outcome,
      reason: p.reason,
      issueNumber: p.issueNumber,
      verdicts: p.verdictIds.length,
      passRate: p.passRate,
      createdAt: p.createdAt.toISOString(),
    })),
    backfills: backfills.map((b) => ({
      id: b.id,
      scorer: b.scorer,
      title: titleOf(b.scorer),
      from: b.fromAt.toISOString(),
      to: b.toAt.toISOString(),
      sample: b.sample,
      createdAt: b.createdAt.toISOString(),
      doneAt: b.doneAt?.toISOString() ?? null,
    })),
    looptraceScores,
    calibration: {
      falsePassMax: set.settings.falsePassMax,
      looptrace: {
        kappaMin: KAPPA_MIN,
        abstentionMax: ABSTENTION_MAX,
        minPairs: MIN_PAIRS,
        aloneDays: LOOPTRACE_ALONE_DAYS,
      },
      scorers: calibration,
    },
  }
}
