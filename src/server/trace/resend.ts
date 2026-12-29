import { and, asc, eq, gte, inArray, isNotNull, lte } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { z } from 'zod'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { agentRun, scorerCalibrationLabel, scorerVerdict, traceOutcome } from '../db/schema'
import { CANDIDATE_DAYS } from '../scoring/calibration-store'
import { SCORER_KEYS, type ScorerKey } from '../scoring/scorers'

import type { OutcomeLabel } from './outcome'
import { outcomeKey, queueOutcome } from './outcome-store'
import { queueTraceInTransaction, traceKey } from './record'
import { claimSent } from './sent-store'
import { queueTruth, truthKey } from './truth-store'
import { queueVerdict, verdictKey } from './verdict-store'

/**
 * The owner's resend (#1748): when the factory moves to another LoopTrace, the passes of a period, then the outcomes,
 * verdicts and truth labels of those passes, are queued again through `export-trace` with the same keys and span
 * ids. What a destination already got is recorded in `trace_sent`, so a second resend to it queues nothing.
 */

/** A period as the owner asks for it: at most `CANDIDATE_DAYS`, the period every judge's calibration reads. */
export const ResendBody = z
  .object({ from: z.coerce.date(), to: z.coerce.date() })
  .strict()
  .refine((body) => body.from < body.to, {
    message: 'the period ends before it starts',
    path: ['to'],
  })
  .refine((body) => body.to.getTime() - body.from.getTime() <= CANDIDATE_DAYS * 86_400_000, {
    message: `a period covers ${CANDIDATE_DAYS} days at most`,
    path: ['to'],
  })
export type ResendBody = z.infer<typeof ResendBody>

/** One export to queue again, as the `export-trace` job takes it. */
export type ResendItem =
  | { kind: 'pass'; runId: number }
  | { kind: 'outcome'; runId: number; label: OutcomeLabel }
  | { kind: 'verdict'; runId: number; verdictId: number }
  | { kind: 'truth'; runId: number; scorer: ScorerKey; label: string; at: Date }

/** The export's key: the job's idempotency key and what `trace_sent` records. */
export function keyOf(item: ResendItem): string {
  switch (item.kind) {
    case 'pass':
      return traceKey(item.runId)
    case 'outcome':
      return outcomeKey(item.runId, item.label)
    case 'verdict':
      return verdictKey(item.verdictId)
    case 'truth':
      return truthKey(item)
  }
}

/** What the resend reads and writes, so its order and its claims are tested without a database. */
export interface ResendStore {
  passes(period: ResendBody): Promise<ResendItem[]>
  outcomes(period: ResendBody): Promise<ResendItem[]>
  verdicts(period: ResendBody): Promise<ResendItem[]>
  truths(period: ResendBody): Promise<ResendItem[]>
  /** Claims the items' keys for the destination and queues those it claimed. Returns how many it queued. */
  queue(destination: string, items: ResendItem[]): Promise<number>
}

export type ResendCounts = { passes: number; outcomes: number; verdicts: number; truths: number }

/**
 * Queues again what `destination` has not got of the period: the passes first, then the outcomes, the verdicts and
 * the truth labels that hang on their traces, each kind queued after the one before.
 */
export async function resendTrace(
  store: ResendStore,
  destination: string,
  period: ResendBody,
): Promise<ResendCounts> {
  const passes = await store.queue(destination, await store.passes(period))
  const outcomes = await store.queue(destination, await store.outcomes(period))
  const verdicts = await store.queue(destination, await store.verdicts(period))
  const truths = await store.queue(destination, await store.truths(period))
  return { passes, outcomes, verdicts, truths }
}

/** The most keys one transaction claims and queues: a long list is queued in several, in order. */
const BATCH = 1_000

type Client = Parameters<typeof queueOutcome>[0]

function enqueue(client: Client, item: ResendItem): Promise<unknown> {
  switch (item.kind) {
    case 'pass':
      return queueTraceInTransaction(client, item.runId)
    case 'outcome':
      return queueOutcome(client, item.runId, item.label)
    case 'verdict':
      return queueVerdict(client, item.runId, item.verdictId)
    case 'truth':
      return queueTruth(client, item.runId, item)
  }
}

const inPeriod = (period: ResendBody) =>
  and(isNotNull(agentRun.taskId), gte(agentRun.at, period.from), lte(agentRun.at, period.to))

/** The resend's store on the factory's database: what `recordPass` and the stores would have queued. */
export function dbResendStore(db: Database): ResendStore {
  return {
    async passes(period) {
      const rows = await db
        .select({ runId: agentRun.id })
        .from(agentRun)
        .where(inPeriod(period))
        .orderBy(asc(agentRun.id))
      return rows.map((r) => ({ kind: 'pass', runId: r.runId }))
    },
    async outcomes(period) {
      const rows = await db
        .select({ runId: traceOutcome.runId, label: traceOutcome.outcome })
        .from(traceOutcome)
        .innerJoin(agentRun, eq(agentRun.id, traceOutcome.runId))
        .where(inPeriod(period))
        .orderBy(asc(traceOutcome.runId), asc(traceOutcome.outcome))
      return rows.map((r) => ({ kind: 'outcome', ...r }))
    },
    async verdicts(period) {
      // Only what `verdictPayloadOf` sends: a judged verdict with a label and its judge's fingerprint.
      const rows = await db
        .select({ runId: scorerVerdict.runId, verdictId: scorerVerdict.id })
        .from(scorerVerdict)
        .innerJoin(agentRun, eq(agentRun.id, scorerVerdict.runId))
        .where(
          and(
            inPeriod(period),
            eq(scorerVerdict.outcome, 'judged'),
            isNotNull(scorerVerdict.label),
            isNotNull(scorerVerdict.fingerprint),
          ),
        )
        .orderBy(asc(scorerVerdict.id))
      return rows.map((r) => ({ kind: 'verdict', ...r }))
    },
    async truths(period) {
      // The truth a scorer holds now: each outcome label as it was last written. A person's label is no truth sent.
      const rows = await db
        .select({
          runId: scorerCalibrationLabel.runId,
          scorer: scorerCalibrationLabel.scorer,
          label: scorerCalibrationLabel.label,
          at: scorerCalibrationLabel.labelledAt,
        })
        .from(scorerCalibrationLabel)
        .innerJoin(agentRun, eq(agentRun.id, scorerCalibrationLabel.runId))
        .where(
          and(
            inPeriod(period),
            eq(scorerCalibrationLabel.source, 'outcome'),
            inArray(scorerCalibrationLabel.scorer, [...SCORER_KEYS]),
          ),
        )
        .orderBy(asc(scorerCalibrationLabel.id))
      return rows.map((r) => ({ kind: 'truth', ...r, scorer: r.scorer as ScorerKey }))
    },
    async queue(destination, items) {
      let queued = 0
      for (let i = 0; i < items.length; i += BATCH) {
        const batch = items.slice(i, i + BATCH)
        const client = await getPool().connect()
        try {
          queued += await drizzle(client, { schema }).transaction(async (tx) => {
            const claimed = new Set(
              await claimSent(tx as unknown as Database, destination, batch.map(keyOf)),
            )
            let n = 0
            for (const item of batch) {
              if (!claimed.has(keyOf(item))) continue
              await enqueue(client as Client, item)
              n++
            }
            return n
          })
        } finally {
          client.release()
        }
      }
      return queued
    },
  }
}
