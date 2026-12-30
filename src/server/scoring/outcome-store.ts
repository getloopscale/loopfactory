import { and, asc, desc, eq, gte, inArray, isNotNull, lte, notInArray, notLike } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import {
  agentRun,
  delivery,
  releaseCheckFinding,
  releaseCheckRound,
  review,
  scorerCalibrationLabel,
  stageEvent,
  task,
  watch,
} from '../db/schema'
import { traceDestination, type TraceEnv } from '../trace/contract'
import { claimSent } from '../trace/sent-store'
import { UNSETTLED_LABEL } from '../trace/truth'
import { queueTruth, truthKey, type EnqueueTruth } from '../trace/truth-store'

import { CANDIDATE_DAYS } from './calibration-store'
import { SETTLE_MS } from './decide'
import type { PassBand } from './evidence'
import {
  OUTCOME_SCORERS,
  outcomeLabels,
  roleBand,
  timedOutRuns,
  type OutcomePass,
  type OutcomeTask,
} from './outcome'
import { scorerOf, type ScorerKey } from './scorers'

/**
 * The reads and writes of the outcome labels (#1659); what an outcome means is decided in `outcome.ts`. The labels
 * are rows of `scorer_calibration_label` with `source = 'outcome'`, and a person's label of the same pass and scorer
 * is never overwritten. With tracing on, every write also queues the scorer's truth for LoopTrace in its own
 * transaction (#1706, `trace/truth.ts`), so LoopTrace calibrates each judge against the label the factory holds.
 */

/** The most passes of the period one pass of the cron reads, the newest first. */
export const OUTCOME_READ = 2_000

/** The labelled-by of an outcome label: nobody labelled it. */
export const OUTCOME_BY = 'outcome'

/** Release check findings still in these states were never reproduced, so they blame nobody. */
const NOT_REPRODUCED = ['found', 'not_reproduced'] as const

const ROLES = [
  ...new Set(OUTCOME_SCORERS.flatMap((key) => [...(scorerOf(key)?.roles ?? [])])),
] as string[]

type Client = Parameters<EnqueueTruth>[0]

/**
 * Runs one write of an outcome label and, when a trace base is set and the write changed a row, queues the truth it
 * leaves (the label, or `UNSETTLED_LABEL` for one removed) in the same transaction. Returns whether it changed a row.
 */
async function writeLabel(
  db: Database,
  trace: { env: TraceEnv; enqueue: EnqueueTruth },
  truth: { runId: number; scorer: ScorerKey; label: string; at: Date },
  write: (db: Database) => Promise<boolean>,
): Promise<boolean> {
  const destination = traceDestination(trace.env)
  if (!destination) return write(db)
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      if (!(await write(tx as unknown as Database))) return false
      await claimSent(tx as unknown as Database, destination, [truthKey(truth)])
      await trace.enqueue(client as Client, truth.runId, truth)
      return true
    })
  } finally {
    client.release()
  }
}

/**
 * The passes of the period an outcome label reads, newest first: the settled passes of the last `CANDIDATE_DAYS` of
 * the roles an outcome labels, no conversation and no quota stop, `read` at most. Each role's band is made of them.
 */
async function periodPasses(db: Database, now: Date, read: number): Promise<OutcomePass[]> {
  const rows = await db
    .select({
      runId: agentRun.id,
      taskId: agentRun.taskId,
      role: agentRun.role,
      at: agentRun.at,
      ok: agentRun.ok,
      costUsd: agentRun.costUsd,
      eventFrom: agentRun.eventFrom,
      eventTo: agentRun.eventTo,
    })
    .from(agentRun)
    .where(
      and(
        isNotNull(agentRun.taskId),
        eq(agentRun.conversation, false),
        eq(agentRun.quota, false),
        inArray(agentRun.role, ROLES as never),
        gte(agentRun.at, new Date(now.getTime() - CANDIDATE_DAYS * 86_400_000)),
        lte(agentRun.at, new Date(now.getTime() - SETTLE_MS)),
      ),
    )
    .orderBy(desc(agentRun.id))
    .limit(read)
  return rows.map((r) => ({
    runId: r.runId,
    taskId: r.taskId!,
    role: r.role,
    at: r.at,
    ok: r.ok,
    costUsd: r.costUsd,
    steps: r.eventFrom !== null && r.eventTo !== null ? r.eventTo - r.eventFrom + 1 : null,
  }))
}

/**
 * The band an `efficiency` judge is shown for a pass (#1812): its role's band over the period the outcome label
 * reads (`periodPasses`, as of `now`), and whether the pass ran out of time, read as the label reads it. Undefined
 * for a pass with no task.
 */
export async function passBandOf(
  db: Database,
  runId: number,
  now: Date,
  read = OUTCOME_READ,
): Promise<PassBand | undefined> {
  const [own] = await db
    .select({ taskId: agentRun.taskId, role: agentRun.role })
    .from(agentRun)
    .where(eq(agentRun.id, runId))
  if (!own || own.taskId === null) return undefined
  const band = roleBand(await periodPasses(db, now, read), own.role)
  const passes = (
    await db
      .select({
        runId: agentRun.id,
        taskId: agentRun.taskId,
        role: agentRun.role,
        at: agentRun.at,
        conversation: agentRun.conversation,
        quota: agentRun.quota,
      })
      .from(agentRun)
      .where(eq(agentRun.taskId, own.taskId))
  ).map((p) => ({ ...p, taskId: p.taskId! }))
  const failures = await db
    .select({
      taskId: stageEvent.taskId,
      stage: stageEvent.stage,
      at: stageEvent.at,
      detail: stageEvent.detail,
    })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, own.taskId), eq(stageEvent.stage, 'failed')))
  return { role: own.role, ...band, outOfTime: timedOutRuns(passes, failures).has(runId) }
}

/**
 * Reads what became of the settled passes of the last `CANDIDATE_DAYS` and keeps their outcome labels in step: a new
 * or changed outcome is written, and an outcome no longer settled or now mixed is removed. A person's label of the
 * pass and scorer stays as it is. Returns how many rows it wrote or removed.
 */
export async function recordOutcomeLabels(
  db: Database,
  now: Date,
  options: { read?: number; env?: TraceEnv; enqueue?: EnqueueTruth } = {},
): Promise<number> {
  const read = options.read ?? OUTCOME_READ
  const trace = { env: options.env ?? process.env, enqueue: options.enqueue ?? queueTruth }
  const window = await periodPasses(db, now, read)
  if (window.length === 0) return 0
  const taskIds = [...new Set(window.map((p) => p.taskId))]

  // Every pass of these tasks, so a send-back or a failure finds the pass before it.
  const passes = (
    await db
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
  ).map((p) => ({ ...p, taskId: p.taskId! }))
  const owners = await db
    .select({ id: task.id, stage: task.stage, repository: task.repository })
    .from(task)
    .where(inArray(task.id, taskIds))
  const reviews = await db
    .select({ taskId: review.taskId, verdict: review.verdict })
    .from(review)
    .where(and(inArray(review.taskId, taskIds), notLike(review.reviewer, 'lens:%')))
    .orderBy(asc(review.id))
  const events = await db
    .select({
      taskId: stageEvent.taskId,
      stage: stageEvent.stage,
      at: stageEvent.at,
      detail: stageEvent.detail,
    })
    .from(stageEvent)
    .where(
      and(inArray(stageEvent.taskId, taskIds), inArray(stageEvent.stage, ['intake', 'failed'])),
    )
  const reverts = await revertsOf(db, taskIds)
  const findings = await releaseFindings(db, owners)

  const firstReview = new Map<number, OutcomeTask['firstReview']>()
  for (const r of reviews) if (!firstReview.has(r.taskId)) firstReview.set(r.taskId, r.verdict)
  const reverted = new Set(reverts.map((r) => r.taskId))
  const tasks = new Map<number, OutcomeTask>(
    owners.map((o) => [
      o.id,
      {
        id: o.id,
        stage: o.stage,
        firstReview: firstReview.get(o.id),
        reverted: reverted.has(o.id),
        releaseFinding: findings.get(o.id)?.verdict,
      },
    ]),
  )
  const derived = outcomeLabels({ label: window, passes, bandPasses: window, tasks, events })

  const runIds = window.map((p) => p.runId)
  const existing = await db
    .select({
      runId: scorerCalibrationLabel.runId,
      scorer: scorerCalibrationLabel.scorer,
      label: scorerCalibrationLabel.label,
      source: scorerCalibrationLabel.source,
    })
    .from(scorerCalibrationLabel)
    .where(inArray(scorerCalibrationLabel.runId, runIds))
  const key = (runId: number, scorer: string) => `${runId}:${scorer}`
  const had = new Map(existing.map((e) => [key(e.runId, e.scorer), e]))
  const wanted = new Set(derived.map((l) => key(l.runId, l.scorer)))
  let changed = 0
  for (const label of derived) {
    const before = had.get(key(label.runId, label.scorer))
    if (before && (before.source === 'person' || before.label === label.label)) continue
    const wrote = await writeLabel(db, trace, { ...label, at: now }, async (tx) => {
      const rows = await tx
        .insert(scorerCalibrationLabel)
        .values({
          runId: label.runId,
          scorer: label.scorer,
          label: label.label,
          labelledBy: OUTCOME_BY,
          labelledAt: now,
          source: 'outcome',
        })
        .onConflictDoUpdate({
          target: [scorerCalibrationLabel.runId, scorerCalibrationLabel.scorer],
          set: { label: label.label, labelledAt: now },
          // A person's label, even one saved since the read, wins.
          setWhere: eq(scorerCalibrationLabel.source, 'outcome'),
        })
        .returning({ runId: scorerCalibrationLabel.runId })
      return rows.length > 0
    })
    if (wrote) changed++
  }
  for (const gone of existing) {
    if (gone.source !== 'outcome' || wanted.has(key(gone.runId, gone.scorer))) continue
    const truth = {
      runId: gone.runId,
      scorer: gone.scorer as ScorerKey,
      label: UNSETTLED_LABEL,
      at: now,
    }
    const removed = await writeLabel(db, trace, truth, async (tx) => {
      const rows = await tx
        .delete(scorerCalibrationLabel)
        .where(
          and(
            eq(scorerCalibrationLabel.runId, gone.runId),
            eq(scorerCalibrationLabel.scorer, gone.scorer),
            eq(scorerCalibrationLabel.source, 'outcome'),
          ),
        )
        .returning({ runId: scorerCalibrationLabel.runId })
      return rows.length > 0
    })
    if (removed) changed++
  }
  return changed
}

/** A merge of a task that got a revert pull request (`watch.revert_url`), and when the watch opened it. */
export type Revert = {
  taskId: number
  sha: string
  pullRequestNumber: number
  revertUrl: string
  at: Date
}

/** The reverts of the tasks' merges, as `task_compliance` and the outcomes sent to LoopTrace read them. */
export async function revertsOf(db: Database, taskIds: readonly number[]): Promise<Revert[]> {
  if (taskIds.length === 0) return []
  const rows = await db
    .select({
      taskId: watch.taskId,
      sha: watch.sha,
      pullRequestNumber: watch.pullRequestNumber,
      revertUrl: watch.revertUrl,
      startedAt: watch.startedAt,
      endedAt: watch.endedAt,
    })
    .from(watch)
    .where(and(inArray(watch.taskId, [...taskIds]), isNotNull(watch.revertUrl)))
    .orderBy(asc(watch.id))
  return rows.map((r) => ({
    taskId: r.taskId,
    sha: r.sha,
    pullRequestNumber: r.pullRequestNumber,
    revertUrl: r.revertUrl!,
    at: r.endedAt ?? r.startedAt,
  }))
}

/** A reproduced finding a release check round found on a task's release. */
export type ReleaseFinding = {
  /** `alone` when the task was the only one the round's releases shipped, `shared` otherwise. */
  verdict: 'alone' | 'shared'
  findingId: number
  title: string
  /** The tag the round tested. */
  tag: string
  /** When the finding was last updated: when it was reproduced. */
  at: Date
}

/**
 * For each task whose release a release check round tested and reproduced a finding in: `alone` when it was the only
 * task that round's releases shipped, `shared` otherwise, with the finding. A round tests its tag and the releases it
 * skipped.
 */
export async function releaseFindings(
  db: Database,
  owners: readonly { id: number; repository: string }[],
): Promise<Map<number, ReleaseFinding>> {
  const out = new Map<number, ReleaseFinding>()
  if (owners.length === 0) return out
  const released = await db
    .select({ taskId: delivery.taskId, tag: delivery.tag })
    .from(delivery)
    .where(
      and(
        inArray(
          delivery.taskId,
          owners.map((o) => o.id),
        ),
        eq(delivery.kind, 'release'),
      ),
    )
  if (released.length === 0) return out
  const repositories = [...new Set(owners.map((o) => o.repository))]
  const rounds = await db
    .select({
      id: releaseCheckRound.id,
      repository: releaseCheckRound.repository,
      tag: releaseCheckRound.tag,
      skippedTags: releaseCheckRound.skippedTags,
    })
    .from(releaseCheckRound)
    .where(inArray(releaseCheckRound.repository, repositories))
  if (rounds.length === 0) return out
  const found = await db
    .select({
      id: releaseCheckFinding.id,
      roundId: releaseCheckFinding.roundId,
      title: releaseCheckFinding.title,
      updatedAt: releaseCheckFinding.updatedAt,
    })
    .from(releaseCheckFinding)
    .where(
      and(
        inArray(
          releaseCheckFinding.roundId,
          rounds.map((r) => r.id),
        ),
        notInArray(releaseCheckFinding.state, [...NOT_REPRODUCED]),
      ),
    )
    .orderBy(asc(releaseCheckFinding.id))
  const broken = rounds.filter((r) => found.some((f) => f.roundId === r.id))
  if (broken.length === 0) return out
  const tags = [...new Set(broken.flatMap((r) => [r.tag, ...r.skippedTags]))]
  // Every task those releases shipped, of any period, so a task is alone only when nothing else was in them.
  const shipped = await db
    .select({ taskId: delivery.taskId, tag: delivery.tag, repository: task.repository })
    .from(delivery)
    .innerJoin(task, eq(task.id, delivery.taskId))
    .where(and(eq(delivery.kind, 'release'), inArray(delivery.tag, tags)))
  const repositoryOf = new Map(owners.map((o) => [o.id, o.repository]))
  for (const round of broken) {
    const finding = found.find((f) => f.roundId === round.id)!
    const covered = new Set([round.tag, ...round.skippedTags])
    const inRound = new Set(
      shipped
        .filter((s) => s.repository === round.repository && covered.has(s.tag))
        .map((s) => s.taskId),
    )
    for (const r of released) {
      if (repositoryOf.get(r.taskId) !== round.repository || !covered.has(r.tag)) continue
      const verdict = inRound.size <= 1 ? 'alone' : 'shared'
      // A task in several broken rounds is shared as soon as one of them is.
      if (out.get(r.taskId)?.verdict !== 'shared') {
        out.set(r.taskId, {
          verdict,
          findingId: finding.id,
          title: finding.title,
          tag: round.tag,
          at: finding.updatedAt,
        })
      }
    }
  }
  return out
}
