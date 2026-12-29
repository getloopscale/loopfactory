import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { scorerVerdict } from '../db/schema'
import { jobBackend } from '../factory/job-backend'

import { traceDestination, type TraceEnv } from './contract'
import { claimSent } from './sent-store'
import { verdictToOtlp } from './verdict'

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
