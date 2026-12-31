/**
 * The `export-trace` job under the Console's rate limit (#1906): wraps the job's definition so every delivery passes
 * its destination's gate (`rate-limit.ts`, kept in Postgres by `rate-limit-store.ts`), and a `TraceRateLimited` its
 * handler throws queues the same input again for after `Retry-After`, under a key of its own, instead of spending an
 * attempt. The attempts spent before such a wait travel with the input as `spent` and still count.
 */

import {
  defineJob,
  NonRetryableError,
  type JobDefinition,
  type JobOptions,
} from 'loopzero/server/jobs'

import { getDb } from '../db'
import { jobBackend } from '../factory/job-backend'
import { traceDestination } from './contract'
import { deferSeconds, sendUnderLimit, waitKey, WAIT_SPREAD_MS, type LimitDeps } from './rate-limit'
import { admitTrace, closeGate, openGate } from './rate-limit-store'

/** What an export queued again needs of its input: the pass it is for and the attempts it spent. */
type Waitable = { runId: number; spent?: number }

/** `defineJob` for `export-trace`: the job, with its handler run under its destination's gate. */
export function defineTraceExportJob<T extends Waitable>(
  name: string,
  options: JobOptions<T>,
): JobDefinition<T> {
  return underTraceLimit(defineJob(name, options))
}

/** The job, with its handler run under the destination's gate. */
export function underTraceLimit<T extends Waitable>(job: JobDefinition<T>): JobDefinition<T> {
  return {
    ...job,
    async handler(ctx) {
      const spent = ctx.input.spent ?? 0
      try {
        await sendUnderLimit(
          traceDestination(),
          async () => {
            await job.handler(ctx)
            // A delivery that ended without a refusal tells the gate the destination answered.
            return true
          },
          limitDeps(job.name, ctx.input, spent + ctx.attempt - 1),
        )
      } catch (error) {
        // An export queued again starts at attempt 1: the attempts it spent before still count.
        if (spent > 0 && spent + ctx.attempt >= job.maxAttempts) {
          throw new NonRetryableError(error instanceof Error ? error.message : String(error))
        }
        throw error
      }
    },
  }
}

/**
 * The destination's gate for one export: the factory's database, and LoopZero's queue to queue the same input again
 * for after the gate, under a key of its own, with the attempts it spent so far.
 */
function limitDeps(name: string, input: Waitable, spent: number): LimitDeps {
  const db = getDb()
  return {
    now: () => new Date(),
    admit: (destination, now) => admitTrace(db, destination, now),
    close: (destination, waitMs, now) => closeGate(db, destination, waitMs, now),
    open: (destination) => openGate(db, destination),
    async defer(until, now) {
      const delaySeconds = deferSeconds(until, now, Math.floor(Math.random() * WAIT_SPREAD_MS))
      await jobBackend().enqueue({
        name,
        input: { ...input, spent },
        idempotencyKey: waitKey(input.runId, now),
        delaySeconds,
      })
      console.log(
        JSON.stringify({
          event: 'trace_export_deferred',
          runId: input.runId,
          until: until.toISOString(),
          delaySeconds,
          spent,
        }),
      )
    },
  }
}
