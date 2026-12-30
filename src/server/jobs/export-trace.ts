import { and, eq } from 'drizzle-orm'
import { defineJob, NonRetryableError } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import { agentRun, traceOutcome } from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { traceDestination } from '../trace/contract'
import { exportTrace, tagTrace } from '../trace/export'
import { isScored, OUTCOME_LABELS, outcomeToOtlp } from '../trace/outcome'
import { loadPass } from '../trace/record'
import {
  deferSeconds,
  EXPORT_MAX_ATTEMPTS,
  sendUnderLimit,
  waitKey,
  WAIT_SPREAD_MS,
  type LimitDeps,
} from '../trace/rate-limit'
import { admitTrace, closeGate, openGate } from '../trace/rate-limit-store'
import { passToOtlp, traceIdOf } from '../trace/spans'
import { outcomeTagsOf } from '../trace/tags-store'
import { truthPayloadOf } from '../trace/truth-store'
import { calibrationPayloadOf, verdictPayloadOf } from '../trace/verdict-store'
import { SCORER_KEYS } from '../scoring/scorers'

const Input = z.object({
  runId: z.number().int().positive(),
  // An outcome of the pass's task, sent as one new span on the pass's trace (`trace/outcome.ts`).
  outcome: z.enum(OUTCOME_LABELS).optional(),
  // A scorer's verdict on the pass, sent as one new span on its trace (`trace/verdict.ts`, #1670).
  verdict: z.number().int().positive().optional(),
  // A calibration run's judgement of the pass, sent as the verdict span of the judge that made it (#1838).
  calibration: z.number().int().positive().optional(),
  // One write of a scorer's truth on the pass, sent as one new span on its trace (`trace/truth.ts`, #1706).
  truth: z
    .object({ scorer: z.enum(SCORER_KEYS), label: z.string().min(1), at: z.iso.datetime() })
    .optional(),
  // The attempts spent before the export was queued again to wait for the rate limit (#1906).
  spent: z.number().int().nonnegative().optional(),
  // Tags learned after the pass (`trace/tags.ts`, #1891): `reverted` for a pass under a reverted configuration.
  tags: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
})
type Input = z.infer<typeof Input>

export default defineJob('export-trace', {
  input: Input,
  // The receiver may be down: a failed post is retried by the queue. The ids are stable, so a retry that
  // follows a post that did arrive sends the same span ids again, never a new span. A refusal for the rate limit
  // spends no attempt: the export is queued again for after `Retry-After`, behind its destination's gate (#1906).
  maxAttempts: EXPORT_MAX_ATTEMPTS,
  async handler({ input, attempt }) {
    const spent = input.spent ?? 0
    try {
      await sendUnderLimit(
        traceDestination(),
        () => exportOne(input),
        limitDeps(input, spent + attempt - 1),
      )
    } catch (error) {
      // An export queued again starts at attempt 1: the attempts it spent before still count.
      if (spent > 0 && spent + attempt >= EXPORT_MAX_ATTEMPTS) {
        throw new NonRetryableError(error instanceof Error ? error.message : String(error))
      }
      throw error
    }
  },
})

/**
 * The destination's gate for one export: the factory's database, and LoopZero's queue to queue the same input again
 * for after the gate, under a key of its own, with the attempts it spent so far.
 */
function limitDeps(input: Input, spent: number): LimitDeps {
  const db = getDb()
  return {
    now: () => new Date(),
    admit: (destination, now) => admitTrace(db, destination, now),
    close: (destination, waitMs, now) => closeGate(db, destination, waitMs, now),
    open: (destination) => openGate(db, destination),
    async defer(until, now) {
      const delaySeconds = deferSeconds(until, now, Math.floor(Math.random() * WAIT_SPREAD_MS))
      await jobBackend().enqueue({
        name: 'export-trace',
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

/** Reads what `input` sends and posts it; says whether it sent. */
async function exportOne(input: Input): Promise<boolean> {
  if (input.tags) {
    const sent = await tagTrace(traceIdOf(input.runId), input.tags)
    console.log(
      JSON.stringify({ event: 'trace_tagged', runId: input.runId, tags: input.tags, sent }),
    )
    return sent
  }
  if (input.truth) {
    const payload = await truthPayloadOf(getDb(), input.runId, input.truth)
    // A pass deleted since: nothing to send.
    if (!payload) return false
    const sent = await exportTrace(payload)
    console.log(
      JSON.stringify({
        event: 'trace_truth_exported',
        runId: input.runId,
        scorer: input.truth.scorer,
        label: input.truth.label,
        sent,
      }),
    )
    return sent
  }
  if (input.verdict) {
    const payload = await verdictPayloadOf(getDb(), input.verdict)
    // A verdict deleted since, or one that holds no label of the judge: nothing to send.
    if (!payload) return false
    const sent = await exportTrace(payload)
    console.log(
      JSON.stringify({
        event: 'trace_verdict_exported',
        runId: input.runId,
        verdict: input.verdict,
        sent,
      }),
    )
    return sent
  }
  if (input.calibration) {
    const payload = await calibrationPayloadOf(getDb(), input.calibration)
    // A judgement deleted since, or one that holds no label of the judge: nothing to send.
    if (!payload) return false
    const sent = await exportTrace(payload)
    console.log(
      JSON.stringify({
        event: 'trace_calibration_exported',
        runId: input.runId,
        calibration: input.calibration,
        sent,
      }),
    )
    return sent
  }
  if (input.outcome) {
    const [row] = await getDb()
      .select({
        taskId: agentRun.taskId,
        score: traceOutcome.score,
        reason: traceOutcome.reason,
        at: traceOutcome.at,
      })
      .from(traceOutcome)
      .innerJoin(agentRun, eq(agentRun.id, traceOutcome.runId))
      .where(and(eq(traceOutcome.runId, input.runId), eq(traceOutcome.outcome, input.outcome)))
    // A pass deleted since: nothing to send.
    if (!row || row.taskId === null) return false
    const sent = await exportTrace(
      outcomeToOtlp(input.runId, row.taskId, {
        label: input.outcome,
        ...row,
        // The stored score of an unscored outcome (`cancelled`) is a placeholder: it is sent with none.
        score: isScored(input.outcome) ? row.score : null,
      }),
    )
    // The outcome, the configuration the pass ran under and a reverted merge, as tags to filter by (#1891).
    const tags = await outcomeTagsOf(getDb(), input.runId, input.outcome)
    const tagged = tags ? await tagTrace(traceIdOf(input.runId), tags) : false
    console.log(
      JSON.stringify({
        event: 'trace_outcome_exported',
        runId: input.runId,
        outcome: input.outcome,
        sent,
        tags: tagged ? tags : [],
      }),
    )
    return sent
  }
  const pass = await loadPass(getDb(), input.runId)
  // The steps are deleted after 30 days, and a pass of a task that is gone has nothing to send.
  if (!pass) return false
  const sent = await exportTrace(passToOtlp(pass.run, pass.task, pass.events))
  console.log(JSON.stringify({ event: 'trace_exported', runId: input.runId, sent }))
  return sent
}
