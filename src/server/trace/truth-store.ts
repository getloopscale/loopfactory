import { eq } from 'drizzle-orm'

import type { Database } from '../db'
import { agentRun } from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import type { ScorerKey } from '../scoring/scorers'

import { truthToOtlp } from './truth'

/** One write of a scorer's truth on a pass, as the `export-trace` job receives it: the label and when it was written. */
export type TruthInput = { scorer: ScorerKey; label: string; at: string }

/** The key of one write's export: the queue holds it once while it waits, and each write is a span of its own. */
export const truthKey = (truth: { runId: number; scorer: string; label: string; at: Date }) =>
  `truth-${truth.runId}-${truth.scorer}-${truth.label}-${truth.at.getTime()}`

type Client = Parameters<ReturnType<typeof jobBackend>['enqueueInTransaction']>[0]

/** Queues the export of one write of a truth in the caller's transaction, so the job never runs for a write undone. */
export type EnqueueTruth = (
  client: Client,
  runId: number,
  truth: { scorer: ScorerKey; label: string; at: Date },
) => Promise<unknown>

export const queueTruth: EnqueueTruth = (client, runId, truth) =>
  jobBackend().enqueueInTransaction(client, {
    name: 'export-trace',
    input: {
      runId,
      truth: { scorer: truth.scorer, label: truth.label, at: truth.at.toISOString() },
    },
    idempotencyKey: truthKey({ runId, ...truth }),
  })

/**
 * The span of one write of a truth, or undefined for a pass that is gone. The job sends what was written when it was
 * queued, not the label the row holds now: a later write queued a span of its own, and LoopTrace pairs the newest.
 */
export async function truthPayloadOf(db: Database, runId: number, truth: TruthInput) {
  const [row] = await db
    .select({ taskId: agentRun.taskId })
    .from(agentRun)
    .where(eq(agentRun.id, runId))
  if (!row || row.taskId === null) return undefined
  return truthToOtlp(runId, row.taskId, { ...truth, at: new Date(truth.at) })
}
