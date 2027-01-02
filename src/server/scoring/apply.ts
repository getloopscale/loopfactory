import { and, eq, inArray, isNull } from 'drizzle-orm'

import { fileOnce } from '../coordinator/file-once'
import type { CoordinatorMode } from '../coordinator/mode'
import type { Database } from '../db'
import {
  agentRun,
  improvementProposal,
  scorerBackfill,
  scorerCalibration,
  scorerVerdict,
  task,
} from '../db/schema'
import type { CreatedIssue, NewIssue } from '../github/issues-api'
import type { TraceEnv } from '../trace/contract'
import {
  judgeEvaluatorName,
  LoopTraceUnreached,
  nativeEvaluatorName,
  type EvaluationAnswer,
  type LoopTraceJudges,
} from '../trace/evaluators'
import { loadPass } from '../trace/record'
import { recordVerdict, type EnqueueCalibration, type EnqueueVerdict } from '../trace/verdict-store'

import { parseVerdict, type DecidedAnswer } from './answer'
import {
  CALIBRATION_PER_PASS,
  DEFAULT_FALSE_PASS_MAX,
  calibrationStatus,
  type CalibrationStatus,
} from './calibration'
import {
  latestCalibrations,
  pendingCalibrations,
  queueStale,
  recordCalibrationResult,
  type CurrentJudge,
} from './calibration-store'
import {
  judgeLabelsOf,
  judgedByLoopTrace,
  loopTraceAlone,
  loopTraceStatus,
  nativeVerdictOf,
  trustedWith,
} from './looptrace-calibration'
import {
  answerOf,
  answeredDays,
  askLoopTrace,
  loopTraceStandings,
  nativeStandings,
  recordNativeUnread,
} from './looptrace-store'
import { passBandOf, recordOutcomeLabels } from './outcome-store'
import {
  BACKFILL_FIRST,
  JUDGE_WINDOW_MS,
  PER_PASS,
  pairKey,
  decideGroups,
  pairsToJudge,
  proposalSignature,
  type GroupDecision,
  type Pair,
} from './decide'
import { judgeMessage, reworkSeen, taskJudgeMessage, type PassIssue } from './evidence'
import {
  groupFacts,
  judgeable,
  judgeableBetween,
  judgeableByTrace,
  listedVerdicts,
  openFailures,
  pendingBackfills,
  FINISHED_STAGES,
  rateOf,
  taskHistory,
  type IssueState,
} from './facts'
import { nativeEvaluatorOf } from './decisions'
import { instructionsFingerprint, type JudgeReply, type ScorerJudge } from './judge'
import { reworkLabel } from './outcome'
import { passChangeOf, type ReadChange } from './pass-change'
import { SELF_IMPROVEMENT_LABELS, proposalIssue } from './proposal'
import {
  HISTORY_JUDGE,
  MODEL_SCORERS,
  SCORERS,
  computedFromHistory,
  failed,
  judgedByModel,
  judgesTask,
  labelOf,
  scorerOf,
  type Scorer,
  type ScorerKey,
} from './scorers'

/**
 * The only module of the self-improvement with side effects (#1098, #1100): it asks the judges, records every
 * verdict and, when the failures of a scorer and role are due, records a proposal and, in `auto`, files it as
 * an issue on the factory's own repository. It changes no agent and opens no pull request: the issue goes
 * through the factory like any other, and a change to an agent's instructions is handed to the owner.
 */

export type SelfImprovementMode = CoordinatorMode

export type ScoringDeps = {
  db: Database
  now?: () => Date
  /** The share of passes each scorer judges on the hourly sample, a percentage; 0 for one turned off. */
  rate: (scorer: ScorerKey) => number
  judge: (scorer: ScorerKey) => ScorerJudge
  /** The model each scorer's judge runs on, recorded with its verdicts. */
  modelOf: (scorer: ScorerKey) => string
  /** The issue a task was created from. */
  readIssue: (repository: string, number: number) => Promise<PassIssue>
  /**
   * What a commit changes since another on a repository, read for a `task_compliance` judge (#2041). Without it the
   * judge is told the change of the pass could not be read.
   */
  readChange?: ReadChange
  /** The factory's own repository, where a proposal is filed. */
  repository: string
  issueState: IssueState
  ensureLabels: (repository: string, labels: typeof SELF_IMPROVEMENT_LABELS) => Promise<void>
  openIssue: (repository: string, issue: NewIssue) => Promise<CreatedIssue>
  /**
   * The most of the passes a person failed a judge may pass before its failures are not trusted to file an issue
   * (#1235); `DEFAULT_FALSE_PASS_MAX` when not given.
   */
  falsePassMax?: number
  /**
   * LoopTrace's judges, when tracing is on (#1670): each scorer's verdicts are calibrated there against the outcome
   * of each pass, and a scorer files only when that calibration agrees with the factory's own. Undefined when
   * tracing is off, and the factory's calibration decides alone.
   */
  looptrace?: LoopTraceJudges
  /** Where the trace base is read from, for the verdict spans; `process.env` when not given. */
  traceEnv?: TraceEnv
  enqueueVerdict?: EnqueueVerdict
  /** Queues the span of a calibration run's judgement (#1838); `queueCalibration` when not given. */
  enqueueCalibration?: EnqueueCalibration
}

export type ScoringResult = {
  judged: number
  failed: number
  /** An answer that did not parse, or a pass with no steps left: recorded, and not asked again. */
  invalid: number
  /** A judge or an issue read that failed: nothing recorded, so the next pass asks again. */
  retry: number
  proposed: number
  /** Entries of a calibration run the judge answered. */
  calibrated: number
}

type VerdictRow = typeof scorerVerdict.$inferInsert

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const unjudged = (
  reason: string,
): Pick<VerdictRow, 'outcome' | 'judged' | 'failed' | 'reason'> => ({
  outcome: 'error',
  judged: false,
  failed: false,
  reason,
})

/** A judge's reply as a verdict: the text judge's answer is parsed, the Decisions judge's is already decided. */
const decidedOf = (scorer: Scorer, reply: JudgeReply): DecidedAnswer =>
  'decided' in reply
    ? reply.decided
    : { answer: parseVerdict(scorer, reply.response), passProbability: null, confidence: null }

type Asked = { taskId: number; cost: number | null } & DecidedAnswer

/**
 * What a scorer's judge answers about a pass or finished task, read the way every verdict is: the same evidence, the same
 * instructions and the same model. Undefined when the pass kept no steps; it throws when the judge or the issue
 * read failed, so the pass is asked about again later.
 */
async function askJudge(
  deps: ScoringDeps,
  scorer: Scorer,
  runId: number,
): Promise<Asked | undefined> {
  if (judgesTask(scorer)) return judgeTask(deps, scorer, runId)
  const pass = await loadPass(deps.db, runId)
  if (!pass) return undefined
  const issue = scorer.needsIssue
    ? await deps.readIssue(pass.task.repository, pass.task.issueNumber)
    : undefined
  // An efficiency judge is shown the band its truth label holds the pass to (#1812).
  const band =
    scorer.key === 'efficiency'
      ? await passBandOf(deps.db, runId, deps.now?.() ?? new Date())
      : undefined
  // A task-compliance judge is shown what the pass owed: the passes before it and what sent it back (#1946).
  const history =
    scorer.key === 'task_compliance' ? await taskHistory(deps.db, pass.task.id) : undefined
  // And the change the pass pushed, against the commit it started from, nothing after it (#2041).
  const change = history
    ? await passChangeOf(history, pass.run, pass.task.repository, deps.readChange)
    : undefined
  const reply = await deps.judge(scorer.key)(
    judgeMessage({ scorer, ...pass, issue, band, history, change }),
  )
  return { taskId: pass.task.id, ...decidedOf(scorer, reply), cost: reply.cost }
}

/** The label a scorer of a task records, with no judge, for a task approved in its first round with no rework. */
const NO_REWORK = 'no_avoidable_rework'

/**
 * Judge the whole task on its first builder pass (#1236), skipping the judge when there was no rework. A scorer
 * computed from history (#1947) asks no judge and reads no issue: its label is the history's (`reworkLabel`).
 */
async function judgeTask(
  deps: ScoringDeps,
  scorer: Scorer,
  runId: number,
): Promise<Asked | undefined> {
  const [owner] = await deps.db
    .select({
      id: task.id,
      repository: task.repository,
      issueNumber: task.issueNumber,
      stage: task.stage,
      awaitingCiSha: task.awaitingCiSha,
    })
    .from(agentRun)
    .innerJoin(task, eq(task.id, agentRun.taskId))
    .where(eq(agentRun.id, runId))
  if (!owner) return undefined
  if (!FINISHED_STAGES.includes(owner.stage) || owner.awaitingCiSha !== null) {
    throw new TaskMoved(owner.id)
  }

  const history = await taskHistory(deps.db, owner.id)
  if (!judgedByModel(scorer)) {
    const computed = reworkLabel(scorer, history)
    return {
      taskId: owner.id,
      answer: computed ? { ...computed, cause: null } : undefined,
      passProbability: null,
      confidence: null,
      cost: 0,
    }
  }
  const clean = labelOf(scorer, NO_REWORK)
  if (!reworkSeen(history) && clean) {
    return {
      taskId: owner.id,
      answer: {
        label: clean,
        reason: 'approved in its first review round with no rework: no judge was asked',
        cause: null,
      },
      passProbability: null,
      confidence: null,
      cost: 0,
    }
  }
  const issue = scorer.needsIssue
    ? await deps.readIssue(owner.repository, owner.issueNumber)
    : undefined
  const reply = await deps.judge(scorer.key)(
    taskJudgeMessage({ scorer, task: owner, history, issue }),
  )
  return { taskId: owner.id, ...decidedOf(scorer, reply), cost: reply.cost }
}

/** One verdict, or undefined when the pass should be asked about again on a later pass. */
async function judgeOne(deps: ScoringDeps, pair: Pair): Promise<VerdictRow | undefined> {
  const scorer = scorerOf(pair.scorer)!
  const asked = await askJudge(deps, scorer, pair.runId)
  if (!asked) return undefined
  const { answer, cost } = asked
  // A verdict computed from history (#1947) names no model and has no fingerprint, so it is never sent to LoopTrace.
  const byModel = judgedByModel(scorer)
  const judgeModel = byModel ? deps.modelOf(scorer.key) : HISTORY_JUDGE
  const base = {
    runId: pair.runId,
    taskId: asked.taskId,
    scorer: scorer.key,
    role: pair.role,
    judgeModel,
    fingerprint: byModel ? instructionsFingerprint(scorer.key, judgeModel) : null,
    passProbability: asked.passProbability,
    confidence: asked.confidence,
  }
  if (!answer) {
    return { ...base, ...unjudged('the judge gave no verdict that reads'), costUsd: cost }
  }
  return {
    ...base,
    outcome: 'judged',
    label: answer.label.value,
    score: answer.label.score,
    judged: answer.label.judged,
    failed: failed(answer.label),
    reason: answer.reason,
    cause: answer.cause,
    costUsd: cost,
  }
}

/** The task left its finished stage since it was picked: the pair waits until its history settles again. */
class TaskMoved extends Error {
  constructor(taskId: number) {
    super(`task ${taskId} moved since it was picked`)
    this.name = 'TaskMoved'
  }
}

/** The issue of a task could not be read: the pair waits for a later pass, and the judge was not asked. */
class IssueUnread extends Error {
  constructor(repository: string, cause: unknown) {
    super(`${repository}: the issue could not be read: ${message(cause)}`)
    this.name = 'IssueUnread'
  }
}

/**
 * The issue reader for one pass of the cron: once a repository's issue could not be read, the other issues of
 * that repository are not asked for in the same pass, so a repository GitHub refuses costs one request a pass.
 */
function onceRefused(read: ScoringDeps['readIssue']): ScoringDeps['readIssue'] {
  const refused = new Map<string, IssueUnread>()
  return async (repository, number) => {
    const before = refused.get(repository)
    if (before) throw before
    try {
      return await read(repository, number)
    } catch (error) {
      const unread = new IssueUnread(repository, error)
      refused.set(repository, unread)
      console.error(
        JSON.stringify({ event: 'scorer_issue_unread', repository, error: unread.message }),
      )
      throw unread
    }
  }
}

/** How much of a pass of the cron is spent: the verdicts recorded and the judges that threw. */
type Spent = { recorded: number; thrown: number }

const full = (spent: Spent) => spent.recorded >= PER_PASS || spent.thrown >= PER_PASS

/**
 * Judges `pairs` in order until `limit` verdicts are recorded for them or the pass is full. A pair whose issue
 * could not be read takes no place, since it asked no judge; a judge that throws does, so a provider that is
 * down ends the pass after `PER_PASS` tries. It answers how many pairs it left without a verdict.
 */
async function judgePairs(
  deps: ScoringDeps,
  pairs: readonly Pair[],
  limit: number,
  spent: Spent,
  result: ScoringResult,
): Promise<number> {
  let own = 0
  let left = pairs.length
  for (const pair of pairs) {
    if (own >= limit || full(spent)) break
    let row: VerdictRow | undefined
    try {
      row = await judgeOne(deps, pair)
    } catch (error) {
      result.retry++
      if (error instanceof IssueUnread || error instanceof TaskMoved) continue
      spent.thrown++
      console.error(
        JSON.stringify({
          event: 'scorer_judge_failed',
          ...pair,
          error: message(error).slice(0, 600),
        }),
      )
      continue
    }
    if (!row) {
      // The pass kept no steps, so no judge can read it: recorded once, so it is not looked at again.
      const [run] = await loadTask(deps.db, pair.runId)
      if (!run) {
        left--
        continue
      }
      row = {
        runId: pair.runId,
        taskId: run.taskId,
        scorer: pair.scorer,
        role: pair.role,
        judgeModel: deps.modelOf(pair.scorer),
        fingerprint: instructionsFingerprint(pair.scorer, deps.modelOf(pair.scorer)),
        ...unjudged('the pass kept no steps to read'),
      }
    }
    // With tracing on, the verdict's span is queued in the same transaction (#1670).
    await recordVerdict(deps.db, row, deps.traceEnv, deps.enqueueVerdict)
    own++
    left--
    spent.recorded++
    if (row.outcome === 'error') result.invalid++
    else {
      result.judged++
      if (row.failed) result.failed++
    }
  }
  return left
}

type Backfill = Awaited<ReturnType<typeof pendingBackfills>>[number]

/** The pairs a backfill still has to judge: its scorer over the passes of its period, at its own sample. */
async function backfillPairs(deps: ScoringDeps, backfill: Backfill, now: Date): Promise<Pair[]> {
  const { passes, judged } = await judgeableBetween(deps.db, backfill.fromAt, backfill.toAt, now)
  return pairsToJudge(passes, [backfill.scorer], judged, () => backfill.sample)
}

/**
 * Judges what the owner asked for, oldest request first, up to `limit` verdicts, and ends a request once none
 * of its pairs is left. One that still has a pair the judge could not be asked about stays open.
 */
async function judgeBackfills(
  deps: ScoringDeps,
  now: Date,
  limit: number,
  spent: Spent,
  result: ScoringResult,
  handed: Handed,
) {
  let taken = 0
  // LoopTrace judges these scorers now (#1745): their backfills wait, open, for the factory's judge to take them back.
  const open = (await pendingBackfills(deps.db)).filter((b) => !handed.has(b.scorer.key))
  for (const [i, backfill] of open.entries()) {
    if (taken >= limit || full(spent)) break
    // An even share of what is left, so a long backfill never holds back the ones queued after it.
    const room = Math.min(limit - taken, PER_PASS - spent.recorded)
    const share = Math.ceil(room / (open.length - i))
    const before = spent.recorded
    const pairs = await backfillPairs(deps, backfill, now)
    const left = await judgePairs(deps, pairs, share, spent, result)
    taken += spent.recorded - before
    if (left > 0) continue
    await deps.db
      .update(scorerBackfill)
      .set({ doneAt: now })
      .where(and(eq(scorerBackfill.id, backfill.id), isNull(scorerBackfill.doneAt)))
  }
}

/** The model and the instructions each scorer's judge has now. */
const currentJudge =
  (deps: ScoringDeps): CurrentJudge =>
  (scorer) => {
    const judgeModel = deps.modelOf(scorer)
    return { judgeModel, fingerprint: instructionsFingerprint(scorer, judgeModel) }
  }

/**
 * Judges the entries of the calibration runs that wait (#1235), oldest first, `CALIBRATION_PER_PASS` at most, apart
 * from the verdicts of the sample. A run for a judge that changed since it was queued is closed as it is, which
 * leaves it stale. The outcome labels are then brought up to date, and a run for the judge as it is now is queued
 * for every scorer whose labelled set calls for one (`queueStale`). A run of a scorer LoopTrace judges (#1746) waits,
 * unjudged and open: the factory asks no judge of its own about that scorer, the Decisions API included.
 */
async function judgeCalibrations(
  base: ScoringDeps,
  now: Date,
  result: ScoringResult,
  handed: Handed,
) {
  const deps = { ...base, readIssue: onceRefused(base.readIssue) }
  const current = currentJudge(deps)
  const spent: Spent = { recorded: 0, thrown: 0 }
  const close = (id: number) =>
    deps.db
      .update(scorerCalibration)
      .set({ doneAt: now })
      .where(and(eq(scorerCalibration.id, id), isNull(scorerCalibration.doneAt)))
  for (const run of await pendingCalibrations(deps.db)) {
    // A scorer no model judges (#1947) needs no calibration: a run left open for it is closed as it is.
    if (!judgedByModel(run.scorer)) {
      await close(run.id)
      continue
    }
    if (handed.has(run.scorer.key)) continue
    const judge = current(run.scorer.key)
    if (run.judgeModel !== judge.judgeModel || run.fingerprint !== judge.fingerprint) {
      await close(run.id)
      continue
    }
    let left = run.entries.length
    for (const entry of run.entries) {
      if (spent.recorded >= CALIBRATION_PER_PASS || spent.thrown >= CALIBRATION_PER_PASS) break
      let asked
      try {
        asked = await askJudge(deps, run.scorer, entry.runId)
      } catch (error) {
        if (error instanceof IssueUnread || error instanceof TaskMoved) continue
        spent.thrown++
        console.error(
          JSON.stringify({
            event: 'scorer_calibration_failed',
            calibration: run.id,
            runId: entry.runId,
            error: message(error).slice(0, 600),
          }),
        )
        continue
      }
      const answer = asked?.answer
      await recordCalibrationResult(
        deps.db,
        {
          id: entry.id,
          runId: entry.runId,
          scorer: run.scorer.key,
          judge: { judgeModel: run.judgeModel, fingerprint: run.fingerprint },
        },
        {
          outcome: answer ? 'judged' : 'error',
          judgeLabel: answer?.label.value ?? null,
          passProbability: asked?.passProbability ?? null,
          reason: answer
            ? answer.reason
            : asked
              ? 'the judge gave no verdict that reads'
              : 'the pass kept no steps to read',
          costUsd: asked?.cost ?? null,
          judgedAt: now,
        },
        deps.traceEnv,
        deps.enqueueCalibration,
      )
      spent.recorded++
      result.calibrated++
      left--
    }
    if (left === 0) await close(run.id)
  }
  // Outcome labels (#1659) come before the queue, so a scorer with enough of them is calibrated with no person.
  await recordOutcomeLabels(deps.db, now)
  await queueStale(deps.db, current, now)
}

/**
 * One pass of judging, `PER_PASS` verdicts at most: a backfill the owner asked for takes the first
 * `BACKFILL_FIRST`, the hourly sample what is left, and the backfill again what the sample did not use.
 */
async function judgePasses(base: ScoringDeps, now: Date, result: ScoringResult, handed: Handed) {
  const deps = { ...base, readIssue: onceRefused(base.readIssue) }
  const spent: Spent = { recorded: 0, thrown: 0 }
  await judgeBackfills(deps, now, BACKFILL_FIRST, spent, result, handed)
  const { passes, judged } = await judgeable(deps.db, now)
  // A scorer LoopTrace judges (#1745) is sampled at 0: the factory asks its judge about none of its passes.
  const rate = (scorer: ScorerKey) => (handed.has(scorer) ? 0 : deps.rate(scorer))
  await judgePairs(deps, pairsToJudge(passes, SCORERS, judged, rate), PER_PASS, spent, result)
  await judgeBackfills(deps, now, PER_PASS, spent, result, handed)
}

/**
 * The scorers LoopTrace judges instead of the factory (#1745), each with its native evaluator and the model and
 * prompt hash its passing calibration was for: the verdicts of that judge are the ones that file.
 */
type Handed = Map<
  ScorerKey,
  {
    evaluatorName: string
    evaluatorId: string
    judgeModel: string
    promptHash: string | null
    /** LoopTrace answered for it on `LOOPTRACE_ALONE_DAYS` days in a row: its factory calibration no longer counts (#1746). */
    alone: boolean
  }
>

/**
 * The scorers whose native evaluator, for the judge as it is now and still configured, has a newest calibration
 * that passes every limit (`handedToLoopTrace`). A scorer that is turned off, or a native evaluator LoopTrace
 * did not answer for last, stays with the factory (`judgedByLoopTrace`).
 */
async function handedScorers(deps: ScoringDeps, now: Date): Promise<Handed> {
  const out: Handed = new Map()
  if (!deps.looptrace) return out
  const current = currentJudge(deps)
  const max = deps.falsePassMax ?? DEFAULT_FALSE_PASS_MAX
  const destination = deps.looptrace.destination
  const standings = await nativeStandings(deps.db, current, destination)
  const answered = await answeredDays(deps.db, current, now, destination)
  for (const scorer of MODEL_SCORERS) {
    const judge = current(scorer.key)
    const rate = deps.rate(scorer.key)
    if (!nativeEvaluatorOf(scorer, judge, rate, deps.looptrace.judgeKeyEnv)) continue
    const newest = standings.get(scorer.key)?.newest
    const name = nativeEvaluatorName(scorer.key, judge)
    if (!newest?.evaluatorId) continue
    if (!judgedByLoopTrace(scorer, answerOf(newest), max, name, rate)) continue
    out.set(scorer.key, {
      evaluatorName: name,
      evaluatorId: newest.evaluatorId,
      judgeModel: newest.judgeModelSeen ?? name,
      promptHash: newest.promptHashSeen,
      alone: loopTraceAlone(answered.get(scorer.key) ?? [], now),
    })
  }
  return out
}

/**
 * Reads the `fail` evaluations of the judging window of each handed scorer's native evaluator and keeps each that
 * lands on a pass with no verdict as a `scorer_verdict` (#1745). They are not sent back to LoopTrace: they are its
 * own. A scorer whose read LoopTrace did not answer is taken back by the factory's judge for this pass, and why
 * is recorded.
 */
async function readNative(deps: ScoringDeps, now: Date, handed: Handed, result: ScoringResult) {
  if (!deps.looptrace || handed.size === 0) return
  const period = { from: new Date(now.getTime() - JUDGE_WINDOW_MS), to: now }
  const { byTrace, judged } = await judgeableByTrace(deps.db, now)
  for (const [key, native] of handed) {
    const scorer = scorerOf(key)!
    const read: EvaluationAnswer[] = []
    try {
      for (const label of judgeLabelsOf(scorer).fail) {
        read.push(...(await deps.looptrace.evaluations(native.evaluatorId, { ...period, label })))
      }
    } catch (error) {
      if (!(error instanceof LoopTraceUnreached)) throw error
      handed.delete(key)
      await recordNativeUnread(deps.db, {
        scorer: key,
        judge: currentJudge(deps)(key),
        evaluatorName: native.evaluatorName,
        destination: deps.looptrace.destination,
        period,
        reason: message(error),
        now,
      })
      continue
    }
    for (const evaluation of read) {
      const row = nativeVerdictOf(
        scorer,
        evaluation,
        byTrace.get(evaluation.traceId),
        native.evaluatorName,
      )
      if (!row || judged.has(pairKey(row.runId, key))) continue
      const inserted = await deps.db
        .insert(scorerVerdict)
        .values({ ...row, createdAt: now })
        .onConflictDoNothing()
        .returning({ id: scorerVerdict.id })
      if (inserted.length === 0) continue
      judged.add(pairKey(row.runId, key))
      result.judged++
      result.failed++
    }
  }
}

async function loadTask(db: Database, runId: number) {
  const rows = await db
    .select({ taskId: agentRun.taskId })
    .from(agentRun)
    .where(eq(agentRun.id, runId))
  return rows.flatMap((row) => (row.taskId === null ? [] : [{ taskId: row.taskId }]))
}

type Propose = Extract<GroupDecision, { action: 'propose' }>
type ProposalRow = typeof improvementProposal.$inferInsert

/** Records one proposal and, in `auto`, files it and marks the verdicts it lists as covered. */
async function proposeOne(
  deps: ScoringDeps,
  decision: Propose,
  now: Date,
  /** `auto` was asked, and the scorer's judge is not calibrated. */
  untrusted = false,
): Promise<ProposalRow> {
  const { mode } = decision
  const scorer = scorerOf(decision.scorer)!
  const signature = proposalSignature(decision.scorer, decision.role, decision.verdictIds)
  const rate = await rateOf(deps.db, decision, now)
  const base = {
    scorer: decision.scorer,
    role: decision.role,
    mode,
    signature,
    verdictIds: decision.verdictIds,
    passRate: rate.judged === 0 ? null : rate.passed / rate.judged,
  }
  const issue = proposalIssue({
    scorer,
    role: decision.role,
    verdicts: await listedVerdicts(deps.db, decision.verdictIds),
    rate,
    factoryRepository: deps.repository,
  })
  if (mode === 'trial') {
    const why = untrusted ? 'not failed by a calibrated judge, ' : ''
    return { ...base, outcome: 'proposed', reason: `${why}would file: ${issue.title}` }
  }
  try {
    const done = await fileOnce(
      deps.db,
      { signature, repository: deps.repository, now },
      async () => {
        await deps.ensureLabels(deps.repository, SELF_IMPROVEMENT_LABELS)
        return deps.openIssue(deps.repository, issue)
      },
    )
    const number = 'filed' in done ? done.filed.number : done.already
    if (number === null) {
      return { ...base, outcome: 'skipped', reason: 'another pass is filing this signature' }
    }
    return {
      ...base,
      outcome: 'proposed',
      reason: 'filed' in done ? `filed: ${issue.title}` : `already filed as #${number}`,
      issueNumber: number,
    }
  } catch (error) {
    return { ...base, outcome: 'error', reason: message(error).slice(0, 600) }
  }
}

async function proposeDue(
  deps: ScoringDeps,
  mode: 'trial' | 'auto',
  now: Date,
  result: ScoringResult,
  handed: Handed,
) {
  const failures = await openFailures(deps.db, now)
  if (failures.length === 0) return
  const facts = await groupFacts(deps.db, deps.repository, deps.issueState)
  const { trusted: trustedScorers, own } =
    mode === 'auto'
      ? await calibrated(deps)
      : { trusted: new Set<ScorerKey>(), own: new Map<ScorerKey, CalibrationStatus>() }
  const current = currentJudge(deps)
  // In `auto` only a failure of a calibrated scorer, recorded by the judge its calibration ran for (the same model
  // and instructions), files an issue. Any other failure is proposed as in `trial`: recorded, and no issue filed.
  // A scorer LoopTrace judges (#1745) files the failures of the judge its passing native calibration was for, and
  // only while the factory's own calibration passes too, until LoopTrace answered for it 14 days in a row (#1746).
  const native = (f: (typeof failures)[number]) => {
    const h = handed.get(f.scorer)
    if (h === undefined || f.judgeModel !== h.judgeModel || f.fingerprint !== h.promptHash) {
      return false
    }
    return trustedWith(own.get(f.scorer) ?? 'never', 'calibrated', { loopTraceAlone: h.alone })
  }
  // A failure computed from history (#1947) needs no calibration: it follows the mode as a calibrated judge's does.
  const trustedFailure = (f: (typeof failures)[number]) =>
    mode === 'auto' &&
    ((computedFromHistory(f.scorer) && f.judgeModel === HISTORY_JUDGE) ||
      native(f) ||
      (trustedScorers.has(f.scorer) &&
        f.judgeModel === current(f.scorer).judgeModel &&
        f.fingerprint === current(f.scorer).fingerprint))
  const decisions = [
    ...decideGroups(failures.filter(trustedFailure), facts, 'auto', now),
    ...decideGroups(
      failures.filter((f) => !trustedFailure(f)),
      facts,
      'trial',
      now,
    ),
  ]
  for (const decision of decisions) {
    if (decision.action !== 'propose') continue
    const row = await proposeOne(deps, decision, now, mode === 'auto' && decision.mode === 'trial')
    await deps.db.transaction(async (tx) => {
      const [proposal] = await tx
        .insert(improvementProposal)
        .values(row)
        .returning({ id: improvementProposal.id })
      if (row.issueNumber === undefined || row.issueNumber === null) return
      // Only a filed issue covers its verdicts: a `trial` row leaves them for `auto`.
      await tx
        .update(scorerVerdict)
        .set({ proposalId: proposal!.id })
        .where(
          and(inArray(scorerVerdict.id, decision.verdictIds), isNull(scorerVerdict.proposalId)),
        )
    })
    if (row.outcome === 'proposed') result.proposed++
  }
}

/**
 * The scorers whose last calibration is current and within the owner's threshold, and, when LoopTrace answered for
 * the judge as it is now, whose calibration there is within every limit too (#1670); with each scorer's own
 * calibration status, which a scorer LoopTrace judges still needs until `LOOPTRACE_ALONE_DAYS` (#1746).
 */
async function calibrated(
  deps: ScoringDeps,
): Promise<{ trusted: Set<ScorerKey>; own: Map<ScorerKey, CalibrationStatus> }> {
  const latest = await latestCalibrations(deps.db)
  const current = currentJudge(deps)
  const max = deps.falsePassMax ?? DEFAULT_FALSE_PASS_MAX
  const standings = deps.looptrace
    ? await loopTraceStandings(deps.db, current, deps.looptrace.destination)
    : new Map()
  const own = new Map<ScorerKey, CalibrationStatus>()
  const trusted = new Set<ScorerKey>()
  for (const scorer of MODEL_SCORERS) {
    if (scorer.calibrated === false) continue
    const status = calibrationStatus(latest.get(scorer.key), current(scorer.key), max)
    own.set(scorer.key, status)
    const standing = standings.get(scorer.key)
    const evaluator = judgeEvaluatorName(scorer.key, current(scorer.key))
    if (
      trustedWith(status, standing && loopTraceStatus(answerOf(standing.deciding), max, evaluator))
    ) {
      trusted.add(scorer.key)
    }
  }
  return { trusted, own }
}

/**
 * One pass: judge the sampled passes that have no verdict yet, then propose for each scorer and role whose
 * failures are due. In `trial` the judges run and every verdict and proposal is recorded, and no issue is filed.
 */
export async function scorePasses(
  deps: ScoringDeps,
  mode: SelfImprovementMode,
): Promise<ScoringResult> {
  const result: ScoringResult = {
    judged: 0,
    failed: 0,
    invalid: 0,
    retry: 0,
    proposed: 0,
    calibrated: 0,
  }
  if (mode === 'off') return result
  const now = (deps.now ?? (() => new Date()))()
  // Who judges each scorer is known first (#1746): the factory asks no judge of its own about a scorer LoopTrace
  // judges, in a calibration run as in the sample.
  const handed = await handedScorers(deps, now)
  await judgeCalibrations(deps, now, result, handed)
  await readNative(deps, now, handed, result)
  await judgePasses(deps, now, result, handed)
  if (deps.looptrace) {
    await askLoopTrace({
      db: deps.db,
      looptrace: deps.looptrace,
      now,
      current: currentJudge(deps),
      rate: deps.rate,
    })
  }
  await proposeDue(deps, mode, now, result, handed)
  return result
}
