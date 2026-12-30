import { and, eq } from 'drizzle-orm'
import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import { agentRun, traceOutcome } from '../db/schema'
import { sendAnnotation } from '../trace/annotation'
import { exportTrace, tagTrace } from '../trace/export'
import { isScored, OUTCOME_LABELS, outcomeToOtlp } from '../trace/outcome'
import { loadPass } from '../trace/record'
import { passToOtlp, traceIdOf } from '../trace/spans'
import { outcomeTagsOf } from '../trace/tags-store'
import { annotationPayloadOf, truthPayloadOf } from '../trace/truth-store'
import { calibrationPayloadOf, verdictPayloadOf } from '../trace/verdict-store'
import { SCORER_KEYS } from '../scoring/scorers'

export default defineJob('export-trace', {
  input: z.object({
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
    // A person's label of the pass for a scorer, sent as a human annotation on its root span, or taken off (#1890).
    annotation: z.object({ scorer: z.enum(SCORER_KEYS) }).optional(),
    // Tags learned after the pass (`trace/tags.ts`, #1891): `reverted` for a pass under a reverted configuration.
    tags: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
  }),
  // The receiver may be down: a failed post is retried by the queue. The ids are stable, so a retry that
  // follows a post that did arrive sends the same span ids again, never a new span.
  maxAttempts: 5,
  async handler({ input }) {
    if (input.annotation) {
      const annotation = await annotationPayloadOf(getDb(), input.runId, input.annotation.scorer)
      // A pass deleted since: nothing to send.
      if (!annotation) return
      const sent = await sendAnnotation(annotation)
      console.log(
        JSON.stringify({
          event: 'trace_annotation_exported',
          runId: input.runId,
          scorer: input.annotation.scorer,
          removed: annotation.remove,
          sent,
        }),
      )
      return
    }
    if (input.tags) {
      const sent = await tagTrace(traceIdOf(input.runId), input.tags)
      console.log(
        JSON.stringify({ event: 'trace_tagged', runId: input.runId, tags: input.tags, sent }),
      )
      return
    }
    if (input.truth) {
      const payload = await truthPayloadOf(getDb(), input.runId, input.truth)
      // A pass deleted since: nothing to send.
      if (!payload) return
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
      return
    }
    if (input.verdict) {
      const payload = await verdictPayloadOf(getDb(), input.verdict)
      // A verdict deleted since, or one that holds no label of the judge: nothing to send.
      if (!payload) return
      const sent = await exportTrace(payload)
      console.log(
        JSON.stringify({
          event: 'trace_verdict_exported',
          runId: input.runId,
          verdict: input.verdict,
          sent,
        }),
      )
      return
    }
    if (input.calibration) {
      const payload = await calibrationPayloadOf(getDb(), input.calibration)
      // A judgement deleted since, or one that holds no label of the judge: nothing to send.
      if (!payload) return
      const sent = await exportTrace(payload)
      console.log(
        JSON.stringify({
          event: 'trace_calibration_exported',
          runId: input.runId,
          calibration: input.calibration,
          sent,
        }),
      )
      return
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
      if (!row || row.taskId === null) return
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
      return
    }
    const pass = await loadPass(getDb(), input.runId)
    // The steps are deleted after 30 days, and a pass of a task that is gone has nothing to send.
    if (!pass) return
    const sent = await exportTrace(passToOtlp(pass.run, pass.task, pass.events))
    console.log(JSON.stringify({ event: 'trace_exported', runId: input.runId, sent }))
  },
})
