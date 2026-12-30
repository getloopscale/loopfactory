import { and, eq, isNotNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { agentRun, scorerCalibration, scorerCalibrationResult, scorerVerdict } from '../db/schema'
import { jobBackend } from '../factory/job-backend'

import { traceDestination, type TraceEnv } from './contract'
import { claimSent } from './sent-store'
import { judgeEvaluatorName, type JudgeIdentity } from './evaluators'
import { calibrationVerdictOf, verdictSpanKey, verdictToOtlp } from './verdict'

/** The key of one verdict's export: the queue holds it once while it waits, and a verdict is recorded once. */
export const verdictKey = (verdictId: number) => `verdict-${verdictId}`

type Client = Parameters<ReturnType<typeof jobBackend>['enqueueInTransaction']>[0]

/** Queues the export of one verdict in the caller's transaction, so the job never runs before its row exists. */
export type EnqueueVerdict = (client: Client, runId: number, verdictId: number) => Promise<unknown>

export const queueVerdict: EnqueueVerdict = (client, runId, verdictId) =>
  jobBackend().enqueueInTransaction(client, {
    name: 'export-trace',
    input: { runId, verdict: verdictId },
    idempotencyKey: verdictKey(verdictId),
  })

type VerdictRow = typeof scorerVerdict.$inferInsert

/**
 * Records a verdict and, when a trace base is set and the judge answered (an error is no verdict of the judge),
 * queues its span in the same transaction (#1670). A verdict is unique per pass and scorer, so recording one again
 * inserts nothing and queues nothing. Returns whether the row was new.
 */
export async function recordVerdict(
  db: Database,
  row: VerdictRow,
  env: TraceEnv = process.env,
  enqueue: EnqueueVerdict = queueVerdict,
): Promise<boolean> {
  const destination = traceDestination(env)
  if (!destination || row.outcome !== 'judged') {
    const inserted = await db
      .insert(scorerVerdict)
      .values(row)
      .onConflictDoNothing()
      .returning({ id: scorerVerdict.id })
    return inserted.length > 0
  }
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      const [inserted] = await tx
        .insert(scorerVerdict)
        .values(row)
        .onConflictDoNothing()
        .returning({ id: scorerVerdict.id })
      if (!inserted) return false
      await claimSent(tx as unknown as Database, destination, [verdictKey(inserted.id)])
      await enqueue(client as Client, row.runId, inserted.id)
      return true
    })
  } finally {
    client.release()
  }
}

/**
 * The span of one stored verdict, or undefined for a verdict that is gone, holds no label of the judge, or was kept
 * before its judge's instructions were (no fingerprint), so no judge's evaluator may hold it.
 */
export async function verdictPayloadOf(db: Database, verdictId: number) {
  const [row] = await db.select().from(scorerVerdict).where(eq(scorerVerdict.id, verdictId))
  if (!row || row.outcome !== 'judged' || row.label === null || row.fingerprint === null) {
    return undefined
  }
  return verdictToOtlp(row.runId, row.taskId, {
    scorer: row.scorer,
    label: row.label,
    score: row.score,
    passProbability: row.passProbability,
    judged: row.judged,
    reason: row.reason,
    judge: { judgeModel: row.judgeModel, fingerprint: row.fingerprint },
    at: row.createdAt,
  })
}

/** The key of one calibration judgement's export (#1838): the queue holds it once while it waits. */
export const calibrationKey = (resultId: number) => `calibration-${resultId}`

/** Queues the export of one calibration judgement in the caller's transaction, so the job never runs before its row. */
export type EnqueueCalibration = (
  client: Client,
  runId: number,
  resultId: number,
) => Promise<unknown>

export const queueCalibration: EnqueueCalibration = (client, runId, resultId) =>
  jobBackend().enqueueInTransaction(client, {
    name: 'export-trace',
    input: { runId, calibration: resultId },
    idempotencyKey: calibrationKey(resultId),
  })

/**
 * Queues the span of a calibration run's judgement as a verdict of the judge that made it (#1838), unless the
 * judge's evaluator has a verdict span for the pass already: a judged verdict of the same judge on it, or a span of
 * another calibration run of that judge claimed for `destination`. Run it in the transaction that records the
 * judgement. Returns whether it queued.
 */
export async function queueCalibrationSpan(
  db: Database,
  client: Client,
  destination: string,
  entry: { resultId: number; runId: number; scorer: string; judge: JudgeIdentity },
  enqueue: EnqueueCalibration = queueCalibration,
): Promise<boolean> {
  const [verdict] = await db
    .select({ id: scorerVerdict.id })
    .from(scorerVerdict)
    .where(
      and(
        eq(scorerVerdict.runId, entry.runId),
        eq(scorerVerdict.scorer, entry.scorer),
        eq(scorerVerdict.judgeModel, entry.judge.judgeModel),
        eq(scorerVerdict.fingerprint, entry.judge.fingerprint),
        eq(scorerVerdict.outcome, 'judged'),
        isNotNull(scorerVerdict.label),
      ),
    )
    .limit(1)
  if (verdict) return false
  const evaluator = judgeEvaluatorName(entry.scorer, entry.judge)
  const [claimed] = await claimSent(db, destination, [verdictSpanKey(entry.runId, evaluator)])
  if (!claimed) return false
  await enqueue(client, entry.runId, entry.resultId)
  return true
}

/**
 * The span of one judgement of a calibration run, as a verdict of the run's judge on the pass (#1838), or undefined
 * for a judgement that is gone, an error, or a label the scorer does not have.
 */
export async function calibrationPayloadOf(db: Database, resultId: number) {
  const [row] = await db
    .select({
      runId: scorerCalibrationResult.runId,
      outcome: scorerCalibrationResult.outcome,
      judgeLabel: scorerCalibrationResult.judgeLabel,
      passProbability: scorerCalibrationResult.passProbability,
      reason: scorerCalibrationResult.reason,
      judgedAt: scorerCalibrationResult.judgedAt,
      scorer: scorerCalibration.scorer,
      judgeModel: scorerCalibration.judgeModel,
      fingerprint: scorerCalibration.fingerprint,
      taskId: agentRun.taskId,
    })
    .from(scorerCalibrationResult)
    .innerJoin(scorerCalibration, eq(scorerCalibration.id, scorerCalibrationResult.calibrationId))
    .innerJoin(agentRun, eq(agentRun.id, scorerCalibrationResult.runId))
    .where(eq(scorerCalibrationResult.id, resultId))
  if (!row || row.taskId === null) return undefined
  const verdict = calibrationVerdictOf({
    ...row,
    judge: { judgeModel: row.judgeModel, fingerprint: row.fingerprint },
  })
  return verdict ? verdictToOtlp(row.runId, row.taskId, verdict) : undefined
}

/**
 * The `trace_sent` key a calibration judgement's span was claimed under (`queueCalibrationSpan`), or undefined for a
 * judgement that is gone.
 */
export async function calibrationSpanKeyOf(
  db: Database,
  resultId: number,
): Promise<string | undefined> {
  const [row] = await db
    .select({
      runId: scorerCalibrationResult.runId,
      scorer: scorerCalibration.scorer,
      judgeModel: scorerCalibration.judgeModel,
      fingerprint: scorerCalibration.fingerprint,
    })
    .from(scorerCalibrationResult)
    .innerJoin(scorerCalibration, eq(scorerCalibration.id, scorerCalibrationResult.calibrationId))
    .where(eq(scorerCalibrationResult.id, resultId))
  if (!row) return undefined
  const evaluator = judgeEvaluatorName(row.scorer, {
    judgeModel: row.judgeModel,
    fingerprint: row.fingerprint,
  })
  return verdictSpanKey(row.runId, evaluator)
}
