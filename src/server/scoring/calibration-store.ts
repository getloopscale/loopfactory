import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray } from 'drizzle-orm'

import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import {
  agentRun,
  scorerCalibration,
  scorerCalibrationLabel,
  scorerCalibrationResult,
  stageEvent,
  task,
} from '../db/schema'
import { traceDestination, type TraceEnv } from '../trace/contract'
import { loadPass } from '../trace/record'
import { queueAnnotation, type EnqueueAnnotation } from '../trace/truth-store'
import {
  queueCalibration,
  queueCalibrationSpan,
  type EnqueueCalibration,
} from '../trace/verdict-store'

import {
  agreementOf,
  candidateOrder,
  drawCalibrationSet,
  labelProblem,
  outOfTime,
  rerunDue,
  reviewRoundsOf,
  sentBackRuns,
  signalsOf,
  type CalibrationEntry,
  type CandidateSignal,
  type CompletedCalibration,
  type LabelProblem,
} from './calibration'
import { SETTLE_MS } from './decide'
import { judgeMessage } from './evidence'
import { taskHistory } from './facts'
import { passChangeOf, type ReadChange } from './pass-change'
import { passBandOf } from './outcome-store'
import {
  MODEL_SCORERS,
  SCORED_ROLES,
  failed,
  isScoredRole,
  judgedByModel,
  labelOf,
  scorerOf,
  type ScorerKey,
} from './scorers'

/** The calibration's reads and writes (#1235); what they mean is decided in `calibration.ts`. */

/** How far back the passes offered for a label go, and how many are offered. */
export const CANDIDATE_DAYS = 30
export const CANDIDATES_SHOWN = 60
const CANDIDATES_READ = 1_000

/** The fingerprint and model a scorer's judge has now. */
export type CurrentJudge = (scorer: ScorerKey) => { judgeModel: string; fingerprint: string }

export class LabelRefused extends Error {
  constructor(readonly problem: LabelProblem | 'scorer' | 'pass') {
    super(`the label cannot be stored: ${problem}`)
    this.name = 'LabelRefused'
  }
}

export class NothingLabelled extends Error {
  constructor(scorer: string) {
    super(`${scorer} has no labelled pass to calibrate on`)
    this.name = 'NothingLabelled'
  }
}

/** Where a person's label goes besides the table: LoopTrace, as a human annotation (#1890). */
export type LabelTrace = { env?: TraceEnv; enqueue?: EnqueueAnnotation }

/**
 * Runs one write of a person's label and, when a trace base is set and the write says so, queues its annotation in
 * the same transaction, so a label the queue refused is never stored and a job never runs for a write undone.
 */
async function writePersonLabel(
  db: Database,
  trace: LabelTrace,
  annotation: { runId: number; scorer: ScorerKey; at: Date },
  write: (db: Database) => Promise<boolean>,
): Promise<void> {
  if (!traceDestination(trace.env ?? process.env)) {
    await write(db)
    return
  }
  const enqueue = trace.enqueue ?? queueAnnotation
  const client = await getPool().connect()
  try {
    await drizzle(client, { schema }).transaction(async (tx) => {
      if (!(await write(tx as unknown as Database))) return
      await enqueue(client as Parameters<EnqueueAnnotation>[0], annotation.runId, annotation)
    })
  } finally {
    client.release()
  }
}

/** Stores a person's label of a pass for a scorer, over the one it had, an outcome label among them. */
export async function saveLabel(
  db: Database,
  input: { runId: number; scorer: string; label: string; by: string; now?: Date },
  trace: LabelTrace = {},
): Promise<void> {
  const scorer = scorerOf(input.scorer)
  // A scorer computed from history (#1947) has no judge to calibrate, so it takes no label.
  if (!scorer || !judgedByModel(scorer)) throw new LabelRefused('scorer')
  const [run] = await db
    .select({
      role: agentRun.role,
      taskId: agentRun.taskId,
      conversation: agentRun.conversation,
      quota: agentRun.quota,
    })
    .from(agentRun)
    .where(eq(agentRun.id, input.runId))
  // Only a pass a scorer judges: an answer to the owner or a quota stop is never offered, so it is never labelled.
  if (!run || run.taskId === null || run.conversation || run.quota) throw new LabelRefused('pass')
  const problem = labelProblem(scorer, run.role, input.label)
  if (problem) throw new LabelRefused(problem)
  const at = input.now ?? new Date()
  await writePersonLabel(db, trace, { runId: input.runId, scorer: scorer.key, at }, async (db) => {
    await db
      .insert(scorerCalibrationLabel)
      .values({
        runId: input.runId,
        scorer: scorer.key,
        label: input.label,
        labelledBy: input.by,
        labelledAt: at,
        source: 'person',
      })
      .onConflictDoUpdate({
        target: [scorerCalibrationLabel.runId, scorerCalibrationLabel.scorer],
        // A person's label replaces an outcome label of the same pass (#1659).
        set: { label: input.label, labelledBy: input.by, labelledAt: at, source: 'person' },
      })
    return true
  })
}

/**
 * Takes a pass out of a scorer's labelled set. A run already queued keeps the copy it took, and the pass's outcome
 * label, if it has one, comes back on a later pass of the cron. A person's label removed takes its annotation off
 * LoopTrace too (#1890); removing anything else queues nothing.
 */
export async function removeLabel(
  db: Database,
  runId: number,
  scorer: string,
  trace: LabelTrace & { now?: Date } = {},
): Promise<void> {
  const own = scorerOf(scorer)
  const remove = (db: Database) =>
    db
      .delete(scorerCalibrationLabel)
      .where(
        and(eq(scorerCalibrationLabel.runId, runId), eq(scorerCalibrationLabel.scorer, scorer)),
      )
      .returning({ source: scorerCalibrationLabel.source })
  if (!own) {
    await remove(db)
    return
  }
  const at = trace.now ?? new Date()
  await writePersonLabel(db, trace, { runId, scorer: own.key, at }, async (db) =>
    (await remove(db)).some((row) => row.source === 'person'),
  )
}

export type Candidate = {
  runId: number
  taskId: number
  repository: string
  issueNumber: number
  role: string
  attempt: number
  ok: boolean
  at: Date
  signals: CandidateSignal[]
  /** The person's label of this pass for each scorer that has one. */
  labels: { scorer: string; label: string; by: string; at: Date }[]
}

/**
 * The passes a person may label: every pass already labelled, whatever its age, since each one is in every
 * calibration run of its scorer and must stay where the owner can change or remove its label; then the settled
 * passes of the last `CANDIDATE_DAYS` a scorer may judge, the newest `read` of them, the ones that went badly first
 * (`candidateOrder`), `CANDIDATES_SHOWN` at most.
 */
export async function candidates(
  db: Database,
  now = new Date(),
  read = CANDIDATES_READ,
): Promise<Candidate[]> {
  // Only a person's labels: outcome labels (#1659) are many and change on their own, so they are not kept here.
  const labelled = await db
    .select()
    .from(scorerCalibrationLabel)
    .where(eq(scorerCalibrationLabel.source, 'person'))
  const labelledIds = [...new Set(labelled.map((l) => l.runId))]
  const columns = {
    runId: agentRun.id,
    taskId: agentRun.taskId,
    role: agentRun.role,
    attempt: agentRun.attempt,
    ok: agentRun.ok,
    at: agentRun.at,
    repository: task.repository,
    issueNumber: task.issueNumber,
  }
  const kept = labelledIds.length
    ? await db
        .select(columns)
        .from(agentRun)
        .innerJoin(task, eq(task.id, agentRun.taskId))
        .where(inArray(agentRun.id, labelledIds))
    : []
  const recent = await db
    .select(columns)
    .from(agentRun)
    .innerJoin(task, eq(task.id, agentRun.taskId))
    .where(
      and(
        isNotNull(agentRun.taskId),
        eq(agentRun.conversation, false),
        eq(agentRun.quota, false),
        inArray(agentRun.role, [...SCORED_ROLES]),
        gte(agentRun.at, new Date(now.getTime() - CANDIDATE_DAYS * 86_400_000)),
        lte(agentRun.at, new Date(now.getTime() - SETTLE_MS)),
        labelledIds.length ? notInArray(agentRun.id, labelledIds) : undefined,
      ),
    )
    .orderBy(desc(agentRun.id))
    .limit(read)
  const rows = [...kept, ...recent]
  const taskIds = [...new Set(rows.map((r) => r.taskId!))]
  // Every pass of these tasks, so a send-back finds the pass before it and the review rounds are all counted.
  const passes = taskIds.length
    ? await db
        .select({
          runId: agentRun.id,
          taskId: agentRun.taskId,
          role: agentRun.role,
          at: agentRun.at,
          conversation: agentRun.conversation,
          quota: agentRun.quota,
        })
        .from(agentRun)
        .where(inArray(agentRun.taskId, taskIds))
    : []
  const events = taskIds.length
    ? await db
        .select({
          taskId: stageEvent.taskId,
          stage: stageEvent.stage,
          detail: stageEvent.detail,
          at: stageEvent.at,
        })
        .from(stageEvent)
        .where(
          and(inArray(stageEvent.taskId, taskIds), inArray(stageEvent.stage, ['failed', 'intake'])),
        )
    : []
  const detailOf = (detail: unknown) => (detail ?? {}) as { error?: unknown }
  const taskPasses = passes.map((p) => ({ ...p, taskId: p.taskId! }))
  const sentBack = sentBackRuns(
    taskPasses,
    events.filter((e) => e.stage === 'intake'),
  )
  const reviewRounds = reviewRoundsOf(taskPasses)
  const timedOut = new Set(
    events
      .filter((e) => {
        const error = detailOf(e.detail).error
        return e.stage === 'failed' && typeof error === 'string' && outOfTime(error)
      })
      .map((e) => e.taskId),
  )
  const candidateOf = (row: (typeof rows)[number]): Candidate => ({
    ...row,
    taskId: row.taskId!,
    signals: signalsOf({
      sentBack: sentBack.has(row.runId),
      ok: row.ok,
      reviewRounds: reviewRounds.get(row.taskId!) ?? 0,
      outOfTime: timedOut.has(row.taskId!),
    }),
    labels: labelled
      .filter((l) => l.runId === row.runId)
      .map((l) => ({ scorer: l.scorer, label: l.label, by: l.labelledBy, at: l.labelledAt })),
  })
  return [
    ...candidateOrder(kept.map(candidateOf)),
    ...candidateOrder(recent.map(candidateOf)).slice(0, CANDIDATES_SHOWN),
  ]
}

/**
 * Queues a calibration run of a scorer: the labelled set as it is now is copied into its entries, so a label
 * changed while it runs does not change what it measures. Every person's label is copied, then outcome labels (#1659)
 * drawn by pass and fail (`drawCalibrationSet`, #1826), and the run records how many of each it drew; a judge
 * measures both the same way.
 */
export async function requestCalibration(
  db: Database,
  input: { scorer: ScorerKey; judgeModel: string; fingerprint: string; by: string; now?: Date },
): Promise<number> {
  return db.transaction(async (tx) => {
    const labels = await tx
      .select({
        runId: scorerCalibrationLabel.runId,
        label: scorerCalibrationLabel.label,
        role: agentRun.role,
        source: scorerCalibrationLabel.source,
      })
      .from(scorerCalibrationLabel)
      .innerJoin(agentRun, eq(agentRun.id, scorerCalibrationLabel.runId))
      .where(eq(scorerCalibrationLabel.scorer, input.scorer))
      .orderBy(desc(scorerCalibrationLabel.runId))
    if (labels.length === 0) throw new NothingLabelled(input.scorer)
    const scorer = scorerOf(input.scorer)!
    // Judged oldest pass first, as the set was before outcome labels.
    const { set, drawnFailing, drawnPassing } = drawCalibrationSet(labels, (l) => {
      const label = labelOf(scorer, l.label)
      return label !== undefined && failed(label)
    })
    const [run] = await tx
      .insert(scorerCalibration)
      .values({
        scorer: input.scorer,
        judgeModel: input.judgeModel,
        fingerprint: input.fingerprint,
        requestedBy: input.by,
        createdAt: input.now ?? new Date(),
        drawnFailing,
        drawnPassing,
      })
      .returning({ id: scorerCalibration.id })
    await tx.insert(scorerCalibrationResult).values(
      set.map((l) => ({
        calibrationId: run!.id,
        runId: l.runId,
        role: l.role,
        humanLabel: l.label,
      })),
    )
    return run!.id
  })
}

/** The runs not done, oldest first, each with the entries the judge was not asked about yet. */
export async function pendingCalibrations(db: Database) {
  const runs = await db
    .select()
    .from(scorerCalibration)
    .where(isNull(scorerCalibration.doneAt))
    .orderBy(asc(scorerCalibration.id))
  if (runs.length === 0) return []
  const open = await db
    .select()
    .from(scorerCalibrationResult)
    .where(
      and(
        inArray(
          scorerCalibrationResult.calibrationId,
          runs.map((r) => r.id),
        ),
        isNull(scorerCalibrationResult.outcome),
      ),
    )
    .orderBy(asc(scorerCalibrationResult.id))
  return runs.flatMap((run) => {
    const scorer = scorerOf(run.scorer)
    if (!scorer) return []
    const entries = open.flatMap((e) =>
      e.calibrationId === run.id && isScoredRole(e.role) ? [{ ...e, role: e.role }] : [],
    )
    return [{ ...run, scorer, entries }]
  })
}

/** What the judge answered about one entry of a calibration run, as it is recorded. */
export type CalibrationAnswer = {
  outcome: 'judged' | 'error'
  judgeLabel: string | null
  /** The probability of the scorer's passing labels, from a judge that gives one; null for a text judge. */
  passProbability: number | null
  reason: string
  costUsd: number | null
  judgedAt: Date
}

/**
 * Records the judge's answer about one entry of a calibration run, once. When a trace base is set and the judge
 * answered, its span is queued in the same transaction as a verdict of the run's judge on the pass (#1838), unless
 * that judge's evaluator has a verdict span for the pass already (`queueCalibrationSpan`). Returns whether the
 * answer was recorded.
 */
export async function recordCalibrationResult(
  db: Database,
  entry: {
    id: number
    runId: number
    scorer: ScorerKey
    judge: { judgeModel: string; fingerprint: string }
  },
  answer: CalibrationAnswer,
  env: TraceEnv = process.env,
  enqueue: EnqueueCalibration = queueCalibration,
): Promise<boolean> {
  const write = (tx: Database) =>
    tx
      .update(scorerCalibrationResult)
      .set(answer)
      .where(and(eq(scorerCalibrationResult.id, entry.id), isNull(scorerCalibrationResult.outcome)))
      .returning({ id: scorerCalibrationResult.id })
  const destination = traceDestination(env)
  if (!destination || answer.outcome !== 'judged') return (await write(db)).length > 0
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      const [written] = await write(tx as unknown as Database)
      if (!written) return false
      await queueCalibrationSpan(
        tx as unknown as Database,
        client as Parameters<EnqueueCalibration>[0],
        destination,
        { resultId: entry.id, runId: entry.runId, scorer: entry.scorer, judge: entry.judge },
        enqueue,
      )
      return true
    })
  } finally {
    client.release()
  }
}

export type LatestCalibration = CompletedCalibration & {
  id: number
  scorer: ScorerKey
  createdAt: Date
  doneAt: Date
  /** The failing and passing outcome labels the run drew (#1826); null for a run queued before it counted them. */
  drawnFailing: number | null
  drawnPassing: number | null
}

/** The last completed run of each scorer, with its agreement. */
export async function latestCalibrations(db: Database): Promise<Map<ScorerKey, LatestCalibration>> {
  const done = await db
    .select()
    .from(scorerCalibration)
    .where(isNotNull(scorerCalibration.doneAt))
    .orderBy(desc(scorerCalibration.id))
  const latest = new Map<ScorerKey, (typeof done)[number]>()
  for (const run of done) {
    const scorer = scorerOf(run.scorer)
    if (scorer && !latest.has(scorer.key)) latest.set(scorer.key, run)
  }
  const ids = [...latest.values()].map((r) => r.id)
  const entries = ids.length
    ? await db
        .select()
        .from(scorerCalibrationResult)
        .where(inArray(scorerCalibrationResult.calibrationId, ids))
    : []
  const out = new Map<ScorerKey, LatestCalibration>()
  for (const [key, run] of latest) {
    const own: CalibrationEntry[] = entries
      .filter((e) => e.calibrationId === run.id)
      .map((e) => ({ humanLabel: e.humanLabel, outcome: e.outcome, judgeLabel: e.judgeLabel }))
    out.set(key, {
      id: run.id,
      scorer: key,
      judgeModel: run.judgeModel,
      fingerprint: run.fingerprint,
      createdAt: run.createdAt,
      doneAt: run.doneAt!,
      drawnFailing: run.drawnFailing,
      drawnPassing: run.drawnPassing,
      agreement: agreementOf(scorerOf(key)!, own),
    })
  }
  return out
}

/** How many passes each scorer has a label for, a person's or an outcome's (#1659). */
export async function labelCounts(db: Database): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  for (const [scorer, tally] of await labelTallies(db)) counts.set(scorer, tally.labels)
  return counts
}

/** How many passes each scorer has a label for, and how many of those labels are failures. */
export async function labelTallies(
  db: Database,
): Promise<Map<string, { labels: number; failing: number }>> {
  const rows = await db
    .select({ scorer: scorerCalibrationLabel.scorer, label: scorerCalibrationLabel.label })
    .from(scorerCalibrationLabel)
  const counts = new Map<string, { labels: number; failing: number }>()
  for (const row of rows) {
    const scorer = scorerOf(row.scorer)
    const label = scorer ? labelOf(scorer, row.label) : undefined
    const count = counts.get(row.scorer) ?? { labels: 0, failing: 0 }
    count.labels++
    if (label && failed(label)) count.failing++
    counts.set(row.scorer, count)
  }
  return counts
}

/** Whether a run of the scorer waits for the judge. */
export async function runningCalibrations(db: Database): Promise<Set<string>> {
  const rows = await db
    .select({ scorer: scorerCalibration.scorer })
    .from(scorerCalibration)
    .where(isNull(scorerCalibration.doneAt))
  return new Set(rows.map((r) => r.scorer))
}

/**
 * Queues a run for every scorer with no run for its judge as it is now (`rerunDue`): one whose judge changed model
 * or instructions since its last run, when it has a labelled set, since its failures stay untrusted until the set is
 * judged again; and one never calibrated, once its labels, outcome ones among them (#1659), are enough. Only a scorer a
 * model judges is calibrated: one computed from history (#1947) never gets a run.
 */
export async function queueStale(db: Database, current: CurrentJudge, now: Date): Promise<number> {
  const counts = await labelTallies(db)
  let queued = 0
  for (const scorer of MODEL_SCORERS) {
    const [latest] = await db
      .select()
      .from(scorerCalibration)
      .where(eq(scorerCalibration.scorer, scorer.key))
      .orderBy(desc(scorerCalibration.id))
      .limit(1)
    const judge = current(scorer.key)
    const count = counts.get(scorer.key) ?? { labels: 0, failing: 0 }
    if (!rerunDue({ ...count, latest, current: judge })) continue
    await requestCalibration(db, { scorer: scorer.key, ...judge, by: 'stale', now })
    queued++
  }
  return queued
}

/**
 * What a scorer's judge reads of a pass, for a person to read before labelling it: the facts and the steps, as the
 * judge gets them, the task so far and the change of the pass a task-compliance judge reads included (#1946, #2041).
 * The issue it also reads is linked from the panel, not read here.
 */
export async function evidenceOf(
  db: Database,
  runId: number,
  scorerKey: string,
  readChange?: ReadChange,
): Promise<string | undefined> {
  const scorer = scorerOf(scorerKey)
  if (!scorer) return undefined
  const pass = await loadPass(db, runId)
  if (!pass) return undefined
  const band = scorer.key === 'efficiency' ? await passBandOf(db, runId, new Date()) : undefined
  const history = scorer.key === 'task_compliance' ? await taskHistory(db, pass.task.id) : undefined
  const change = history
    ? await passChangeOf(history, pass.run, pass.task.repository, readChange)
    : undefined
  return judgeMessage({ scorer, ...pass, band, history, change })
}
