import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray } from 'drizzle-orm'

import type { Database } from '../db'
import {
  agentRun,
  scorerCalibration,
  scorerCalibrationLabel,
  scorerCalibrationResult,
  stageEvent,
  task,
} from '../db/schema'
import { loadPass } from '../trace/record'

import {
  agreementOf,
  candidateOrder,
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
import { SCORED_ROLES, SCORERS, isScoredRole, scorerOf, type ScorerKey } from './scorers'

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

/** Stores a person's label of a pass for a scorer, over the one it had. */
export async function saveLabel(
  db: Database,
  input: { runId: number; scorer: string; label: string; by: string; now?: Date },
): Promise<void> {
  const scorer = scorerOf(input.scorer)
  if (!scorer) throw new LabelRefused('scorer')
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
  await db
    .insert(scorerCalibrationLabel)
    .values({
      runId: input.runId,
      scorer: scorer.key,
      label: input.label,
      labelledBy: input.by,
      labelledAt: at,
    })
    .onConflictDoUpdate({
      target: [scorerCalibrationLabel.runId, scorerCalibrationLabel.scorer],
      set: { label: input.label, labelledBy: input.by, labelledAt: at },
    })
}

/** Takes a pass out of a scorer's labelled set. A run already queued keeps the copy it took. */
export async function removeLabel(db: Database, runId: number, scorer: string): Promise<void> {
  await db
    .delete(scorerCalibrationLabel)
    .where(and(eq(scorerCalibrationLabel.runId, runId), eq(scorerCalibrationLabel.scorer, scorer)))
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
  const labelled = await db.select().from(scorerCalibrationLabel)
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
 * changed while it runs does not change what it measures.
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
      })
      .from(scorerCalibrationLabel)
      .innerJoin(agentRun, eq(agentRun.id, scorerCalibrationLabel.runId))
      .where(eq(scorerCalibrationLabel.scorer, input.scorer))
    if (labels.length === 0) throw new NothingLabelled(input.scorer)
    const [run] = await tx
      .insert(scorerCalibration)
      .values({
        scorer: input.scorer,
        judgeModel: input.judgeModel,
        fingerprint: input.fingerprint,
        requestedBy: input.by,
        createdAt: input.now ?? new Date(),
      })
      .returning({ id: scorerCalibration.id })
    await tx.insert(scorerCalibrationResult).values(
      labels.map((l) => ({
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

export type LatestCalibration = CompletedCalibration & {
  id: number
  scorer: ScorerKey
  createdAt: Date
  doneAt: Date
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
      agreement: agreementOf(scorerOf(key)!, own),
    })
  }
  return out
}

/** How many passes each scorer has a person's label for. */
export async function labelCounts(db: Database): Promise<Map<string, number>> {
  const rows = await db
    .select({ scorer: scorerCalibrationLabel.scorer })
    .from(scorerCalibrationLabel)
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.scorer, (counts.get(row.scorer) ?? 0) + 1)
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
 * Queues a run for every scorer whose judge changed model or instructions since its last run, when it has a
 * labelled set: its failures stay untrusted until the set is judged again by the judge as it is now.
 */
export async function queueStale(db: Database, current: CurrentJudge, now: Date): Promise<number> {
  const counts = await labelCounts(db)
  let queued = 0
  for (const scorer of SCORERS) {
    const [latest] = await db
      .select()
      .from(scorerCalibration)
      .where(eq(scorerCalibration.scorer, scorer.key))
      .orderBy(desc(scorerCalibration.id))
      .limit(1)
    const judge = current(scorer.key)
    if (!rerunDue({ labels: counts.get(scorer.key) ?? 0, latest, current: judge })) continue
    await requestCalibration(db, { scorer: scorer.key, ...judge, by: 'stale', now })
    queued++
  }
  return queued
}

/**
 * What a scorer's judge reads of a pass, for a person to read before labelling it: the facts and the steps, as the
 * judge gets them. The issue a task-compliance judge also reads is linked from the panel, not read here.
 */
export async function evidenceOf(
  db: Database,
  runId: number,
  scorerKey: string,
): Promise<string | undefined> {
  const scorer = scorerOf(scorerKey)
  if (!scorer) return undefined
  const pass = await loadPass(db, runId)
  if (!pass) return undefined
  return judgeMessage({ scorer, ...pass })
}
