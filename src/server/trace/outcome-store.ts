import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { agentRun, stageEvent, traceOutcome } from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { isSendBack } from '../scoring/calibration'

import { traceEndpoint, type TraceEnv } from './export'
import { outcomeScore, type OutcomeLabel } from './outcome'

/** The key of one outcome's export: the queue holds it once while it waits, `trace_outcome` for good. */
export const outcomeKey = (runId: number, label: OutcomeLabel) => `outcome-${runId}-${label}`

type Client = Parameters<ReturnType<typeof jobBackend>['enqueueInTransaction']>[0]

/** Queues the export of one outcome in the caller's transaction, so the job never runs before its row exists. */
export type EnqueueOutcome = (
  client: Client,
  runId: number,
  label: OutcomeLabel,
) => Promise<unknown>

export const queueOutcome: EnqueueOutcome = (client, runId, label) =>
  jobBackend().enqueueInTransaction(client, {
    name: 'export-trace',
    input: { runId, outcome: label },
    idempotencyKey: outcomeKey(runId, label),
  })

export type Settled = {
  taskId: number
  label: OutcomeLabel
  score: number
  reason: string
  /** When it settled: the passes recorded up to then carry it. */
  at: Date
}

/**
 * Claims the outcome for each pass of the task recorded up to `settled.at` that does not carry it yet, and queues
 * one `export-trace` for each claim, in one transaction. Returns the passes queued: settling the same outcome again
 * queues none. With no trace endpoint set it claims nothing, as `recordPass` queues nothing.
 */
export async function settleOutcome(
  settled: Settled,
  env: TraceEnv = process.env,
  enqueue: EnqueueOutcome = queueOutcome,
): Promise<number[]> {
  if (!traceEndpoint(env)) return []
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      const passes = await tx
        .select({ id: agentRun.id })
        .from(agentRun)
        .where(and(eq(agentRun.taskId, settled.taskId), lte(agentRun.at, settled.at)))
        .orderBy(asc(agentRun.id))
      if (passes.length === 0) return []
      const claimed = await tx
        .insert(traceOutcome)
        .values(
          passes.map(({ id }) => ({
            runId: id,
            outcome: settled.label,
            score: settled.score,
            reason: settled.reason.slice(0, 2000),
            at: settled.at,
          })),
        )
        .onConflictDoNothing()
        .returning({ runId: traceOutcome.runId })
      const ids = claimed.map((c) => c.runId).sort((a, b) => a - b)
      for (const id of ids) await enqueue(client as Client, id, settled.label)
      return ids
    })
  } finally {
    client.release()
  }
}

/** How far back a sweep reads settled outcomes: a sweep that did not run for a while still sends them. */
export const OUTCOME_WINDOW_MS = 7 * 86_400_000

const noteOf = (detail: unknown) => {
  const note = (detail as { note?: unknown } | null)?.note
  return typeof note === 'string' && note.trim() ? note.trim() : undefined
}

/**
 * The outcomes settled in the window, as stage events tell them: each send-back that stands (`isSendBack`, the
 * calibration's reading) is `sent_back` for the passes before it, and a task's first release is `released`,
 * scored 1 only when no send-back stood before it. Pure, so the reading is tested without a database.
 */
export function outcomesOf(
  events: readonly { taskId: number; stage: string; detail: unknown; at: Date }[],
  since: Date,
): Settled[] {
  const out: Settled[] = []
  const byTask = new Map<number, typeof events>()
  for (const e of events) byTask.set(e.taskId, [...(byTask.get(e.taskId) ?? []), e])
  for (const [taskId, list] of byTask) {
    const sorted = [...list].sort((a, b) => a.at.getTime() - b.at.getTime())
    let sendBacks = 0
    for (const e of sorted) {
      if (e.stage === 'intake' && isSendBack(e.detail)) {
        sendBacks++
        if (e.at >= since) {
          const note = noteOf(e.detail)
          out.push({
            taskId,
            label: 'sent_back',
            score: outcomeScore('sent_back', true),
            reason: note ? `sent back: ${note}` : 'sent back',
            at: e.at,
          })
        }
      }
      if (e.stage === 'released') {
        if (e.at >= since)
          out.push({
            taskId,
            label: 'released',
            score: outcomeScore('released', sendBacks > 0),
            reason:
              sendBacks > 0
                ? `released after ${sendBacks} send-back${sendBacks === 1 ? '' : 's'}`
                : 'released with no send-back',
            at: e.at,
          })
        break
      }
    }
  }
  return out
}

/**
 * Sends the outcomes settled in the last `OUTCOME_WINDOW_MS`: each is claimed per pass, so a sweep that sees one
 * again queues nothing. `reverted`, `ci_red` and `release_check_found` have no reading here yet.
 */
export async function settleOutcomes(
  db: Database,
  now: Date = new Date(),
  env: TraceEnv = process.env,
  enqueue: EnqueueOutcome = queueOutcome,
): Promise<{ outcomes: number; queued: number }> {
  if (!traceEndpoint(env)) return { outcomes: 0, queued: 0 }
  const since = new Date(now.getTime() - OUTCOME_WINDOW_MS)
  const recent = await db
    .selectDistinct({ taskId: stageEvent.taskId })
    .from(stageEvent)
    .where(and(inArray(stageEvent.stage, ['intake', 'released']), gte(stageEvent.at, since)))
  if (recent.length === 0) return { outcomes: 0, queued: 0 }
  // The whole history of those tasks: a send-back before the window still takes the release's score.
  const events = await db
    .select({
      taskId: stageEvent.taskId,
      stage: stageEvent.stage,
      detail: stageEvent.detail,
      at: stageEvent.at,
    })
    .from(stageEvent)
    .where(
      and(
        inArray(
          stageEvent.taskId,
          recent.map((r) => r.taskId),
        ),
        inArray(stageEvent.stage, ['intake', 'released']),
      ),
    )
  const outcomes = outcomesOf(events, since)
  let queued = 0
  for (const settled of outcomes) queued += (await settleOutcome(settled, env, enqueue)).length
  return { outcomes: outcomes.length, queued }
}
