import { and, asc, eq, gte, inArray, lte, notExists } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { agentRun, delivery, stageEvent, task, traceOutcome, watch } from '../db/schema'
import { CHECKS_FEEDBACK_OPENING } from '../factory/ci-wait'
import { jobBackend } from '../factory/job-backend'
import { isSendBack, lastPassesBefore } from '../scoring/calibration'
import { releaseFindings, revertsOf } from '../scoring/outcome-store'

import { traceBase, traceDestination, type TraceEnv } from './contract'
import { outcomeScore, type OutcomeLabel } from './outcome'
import { claimSent } from './sent-store'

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
  /** Null for an outcome that is not scored (`cancelled`). */
  score: number | null
  reason: string
  /** When it settled: the passes recorded up to then carry it. */
  at: Date
  /**
   * Which of those passes it blames: every one (the default), or only the task's last builder pass, as
   * `task_compliance` blames a revert or a release finding (#1659).
   */
  blame?: 'last_builder'
}

/** Later than any pass: every pass of a task is before it. */
const END_OF_TIME = new Date(8.64e15)

/**
 * Claims the outcome for each pass of the task recorded up to `settled.at` that does not carry it yet, and queues
 * one `export-trace` for each claim, in one transaction. Returns the passes queued: settling the same outcome again
 * queues none. With no trace base set it claims nothing, as `recordPass` queues nothing.
 *
 * `cancelled` is claimed only while the task is still cancelled, and only for passes that carry no other outcome:
 * a task that started over is scored by what happens to it next, and a pass already sent back keeps that.
 */
export async function settleOutcome(
  settled: Settled,
  env: TraceEnv = process.env,
  enqueue: EnqueueOutcome = queueOutcome,
): Promise<number[]> {
  const destination = traceDestination(env)
  if (!destination) return []
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      const cancelled = settled.label === 'cancelled'
      if (cancelled) {
        const [own] = await tx
          .select({ stage: task.stage })
          .from(task)
          .where(eq(task.id, settled.taskId))
        if (own?.stage !== 'cancelled') return []
      }
      const recorded = await tx
        .select({
          id: agentRun.id,
          role: agentRun.role,
          at: agentRun.at,
          conversation: agentRun.conversation,
          quota: agentRun.quota,
        })
        .from(agentRun)
        .where(
          and(
            eq(agentRun.taskId, settled.taskId),
            lte(agentRun.at, settled.at),
            cancelled
              ? notExists(
                  tx
                    .select({ runId: traceOutcome.runId })
                    .from(traceOutcome)
                    .where(eq(traceOutcome.runId, agentRun.id)),
                )
              : undefined,
          ),
        )
        .orderBy(asc(agentRun.id))
      const passes =
        settled.blame === 'last_builder'
          ? lastPassesBefore(
              recorded.map((p) => ({ ...p, runId: p.id, taskId: settled.taskId })),
              settled.taskId,
              END_OF_TIME,
            )
              .filter((p) => p.role === 'builder')
              .map((p) => ({ id: p.runId }))
          : recorded
      if (passes.length === 0) return []
      const claimed = await tx
        .insert(traceOutcome)
        .values(
          passes.map(({ id }) => ({
            runId: id,
            outcome: settled.label,
            // The column is NOT NULL: an unscored outcome keeps a placeholder no reader uses (`isScored`).
            score: settled.score ?? 0,
            reason: settled.reason.slice(0, 2000),
            at: settled.at,
          })),
        )
        .onConflictDoNothing()
        .returning({ runId: traceOutcome.runId })
      const ids = claimed.map((c) => c.runId).sort((a, b) => a - b)
      await claimSent(
        tx as unknown as Database,
        destination,
        ids.map((id) => outcomeKey(id, settled.label)),
      )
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

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')

/** The checks a note of `checksFeedback` lists, one `- name: url` line each. */
const checksOf = (note: string) =>
  note
    .split('\n\n')[0]!
    .split('\n')
    .flatMap((line) => {
      const m = /^- (.+?): \S+/.exec(line)
      return m ? [m[1]!] : []
    })

/**
 * A required check that failed on the work's pull request after review: an automatic send-back of
 * `integrate-after-ci` with the checks' feedback, or the handoff once they still fail (`ci_red` cause). Its reason
 * names the checks, or says what the handoff said.
 */
function ciRedOf(stage: string, detail: unknown): string | undefined {
  const d = (detail ?? {}) as Record<string, unknown>
  if (stage === 'intake' && isSendBack(detail) && d.automatic === true) {
    const note = textOf(d.note)
    if (!note.startsWith(CHECKS_FEEDBACK_OPENING)) return undefined
    const checks = checksOf(note)
    return checks.length > 0
      ? `required check${checks.length === 1 ? '' : 's'} failed: ${checks.join(', ')}`
      : note.split('\n')[0]!
  }
  if (stage === 'handoff' && d.cause === 'ci_red') {
    const reason = textOf(d.reason).split('\n\n')[0]!.trim()
    return reason ? `required checks failed: ${reason}` : 'required checks failed'
  }
  return undefined
}

/**
 * The outcomes settled in the window, as stage events tell them: each send-back that stands (`isSendBack`, the
 * calibration's reading) is `sent_back` for the passes before it, a required check that failed after review
 * (`ciRedOf`) is `ci_red` for them too, and a task's first release is `released`, scored 1 only when no send-back
 * stood before it. A task whose last event is `cancelled`, never released, is `cancelled` with no score, naming why
 * (#1847); one that started over after it has an `intake` event after it and is not. Pure, so the reading is
 * tested without a database.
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
      const ciRed = ciRedOf(e.stage, e.detail)
      if (ciRed !== undefined && e.at >= since) {
        out.push({
          taskId,
          label: 'ci_red',
          score: outcomeScore('ci_red', true),
          reason: ciRed,
          at: e.at,
        })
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
    const last = sorted[sorted.length - 1]
    if (
      last?.stage === 'cancelled' &&
      last.at >= since &&
      !sorted.some((e) => e.stage === 'released')
    ) {
      const why = textOf((last.detail as { reason?: unknown } | null)?.reason).trim()
      out.push({
        taskId,
        label: 'cancelled',
        score: null,
        reason: why ? `cancelled: ${why}` : 'cancelled',
        at: last.at,
      })
    }
  }
  return out
}

/** The stage events the outcomes are read from. */
const STAGES = ['intake', 'released', 'handoff', 'cancelled'] as const

/**
 * The outcomes of the tasks' merges, from the facts `task_compliance` reads (#1659): a revert pull request opened
 * on a merge is `reverted`, and a release check finding reproduced on releases that shipped only the task's merge
 * is `release_check_found`. Both blame the task's last builder pass and score 0.
 */
async function mergeOutcomesOf(db: Database, since: Date): Promise<Settled[]> {
  const reverting = await db
    .selectDistinct({ taskId: watch.taskId })
    .from(watch)
    .where(gte(watch.endedAt, since))
  // A release check runs after the release: the releases of two windows are the ones a finding may still name.
  const releasedSince = new Date(since.getTime() - OUTCOME_WINDOW_MS)
  const delivered = await db
    .selectDistinct({ taskId: delivery.taskId })
    .from(delivery)
    .where(and(eq(delivery.kind, 'release'), gte(delivery.at, releasedSince)))
  const out: Settled[] = []
  for (const r of await revertsOf(
    db,
    reverting.map((w) => w.taskId),
  )) {
    if (r.at < since) continue
    out.push({
      taskId: r.taskId,
      label: 'reverted',
      score: outcomeScore('reverted', true),
      reason: `merge ${r.sha.slice(0, 7)} (pull request #${r.pullRequestNumber}) reverted by ${r.revertUrl}`,
      at: r.at,
      blame: 'last_builder',
    })
  }
  if (delivered.length === 0) return out
  const owners = await db
    .select({ id: task.id, repository: task.repository })
    .from(task)
    .where(
      inArray(
        task.id,
        delivered.map((d) => d.taskId),
      ),
    )
  for (const [taskId, f] of await releaseFindings(db, owners)) {
    if (f.verdict !== 'alone' || f.at < since) continue
    out.push({
      taskId,
      label: 'release_check_found',
      score: outcomeScore('release_check_found', true),
      reason: `release check finding #${f.findingId} on ${f.tag}: ${f.title}`,
      at: f.at,
      blame: 'last_builder',
    })
  }
  return out
}

/**
 * Sends the outcomes settled in the last `OUTCOME_WINDOW_MS`: `released`, `sent_back`, `ci_red` and `cancelled` from
 * the stage events (`outcomesOf`), `reverted` and `release_check_found` from the merges (`mergeOutcomesOf`). Each is claimed
 * per pass, so a sweep that sees one again queues nothing.
 */
export async function settleOutcomes(
  db: Database,
  now: Date = new Date(),
  env: TraceEnv = process.env,
  enqueue: EnqueueOutcome = queueOutcome,
): Promise<{ outcomes: number; queued: number }> {
  if (!traceBase(env)) return { outcomes: 0, queued: 0 }
  const since = new Date(now.getTime() - OUTCOME_WINDOW_MS)
  const recent = await db
    .selectDistinct({ taskId: stageEvent.taskId })
    .from(stageEvent)
    .where(and(inArray(stageEvent.stage, [...STAGES]), gte(stageEvent.at, since)))
  // The whole history of those tasks: a send-back before the window still takes the release's score.
  const events =
    recent.length === 0
      ? []
      : await db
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
              inArray(stageEvent.stage, [...STAGES]),
            ),
          )
  // `cancelled` last: it is claimed only by passes that no other outcome of this sweep claimed.
  const outcomes = [...outcomesOf(events, since), ...(await mergeOutcomesOf(db, since))].sort(
    (a, b) => Number(a.label === 'cancelled') - Number(b.label === 'cancelled'),
  )
  let queued = 0
  for (const settled of outcomes) queued += (await settleOutcome(settled, env, enqueue)).length
  return { outcomes: outcomes.length, queued }
}
