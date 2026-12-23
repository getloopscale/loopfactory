import type { Pool } from 'pg'

import { openAmong, type BlockerReads } from '../factory/blocker-check'
import { refOf, withoutOwn } from '../factory/blockers'
import { errorMessage } from '../factory/error-message'
import { fetchIssue } from '../github/issues'

import {
  applyAcceptance,
  applyOrder,
  askOwner,
  blockTask,
  recordDecision,
  type AskDeps,
  type AskedRun,
  type DraftDeps,
} from './apply'
import {
  readinessKey,
  readQueue,
  readRecordedOrders,
  readRecordedReadiness,
  type FactsDeps,
  type QueuedRunWithIssue,
  type ReadinessRecord,
} from './facts'
import type { AcceptanceDrafter, ReadinessJudge } from './judge'
import { passIsOff, type SchedulerMode, type SchedulerModes } from './mode'
import {
  isBug,
  orderHead,
  orderToRecord,
  planOrder,
  priorityOf,
  unblocksOf,
  type Placement,
  type QueuedEntry,
} from './order'
import { eq, sql } from 'drizzle-orm'

import { schedulerDecision } from '../db/schema'

import {
  bodyHash,
  parseCriteria,
  parseReadiness,
  readinessMessage,
  readinessStep,
  refinementReason,
} from './readiness'

/**
 * One pass of the scheduler: first the readiness of each newly queued issue (the only step with a model),
 * then the order of the queued runs. It reads the facts (`facts.ts`), decides with pure functions
 * (`readiness.ts`, `order.ts`), records every decision and, in `auto` only, applies it (`apply.ts`). In
 * `trial` nothing changes on a job, a task or an issue.
 */

export type SchedulerDeps = FactsDeps &
  AskDeps &
  Partial<Pick<DraftDeps, 'issues'>> &
  Pick<BlockerReads, 'fetchIssue'> & {
    judge: ReadinessJudge
    drafter?: AcceptanceDrafter
    /** How long a verdict, or a draft of criteria, is waited for (`JUDGE_TIMEOUT_MS` by default). */
    judgeTimeoutMs?: number
  }

export type ScheduleResult = {
  judged: number
  asked: number
  recorded: number
  moved: number
  /** Readings or verdicts that could not be had, each logged. */
  failed: number
}

type Active = Exclude<SchedulerMode, 'off'>

const log = (event: string, fields: Record<string, unknown>) =>
  console.error(JSON.stringify({ event, ...fields }))

/** A queued run whose issue was read. */
type ReadRun = QueuedRunWithIssue & { issue: { read: true } }

const isRead = (run: QueuedRunWithIssue): run is ReadRun => run.issue.read

/**
 * A run whose issue is judged: a queued one the scheduler read (`jobId`), or one a worker holds (`jobId` null,
 * `start-readiness.ts`).
 */
export type JudgedRun = AskedRun & { issue: { value: { title: string; body: string } } }

/** The longest a verdict is waited for. A worker's run waits for it, so it is bounded; a later answer is dropped. */
export const JUDGE_TIMEOUT_MS = 90_000

/** The answer of a one-round model (the judge, the drafter), or why there is none: it threw, or did not answer within `ms`. */
export async function answerWithin(
  judge: ReadinessJudge | AcceptanceDrafter,
  message: string,
  ms: number,
  who = 'the judge',
): Promise<{ response: string; cost: number } | { error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<{ error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ error: `${who} did not answer within ${ms} ms` }), ms)
  })
  try {
    return await Promise.race([
      judge(message).catch((error: unknown) => ({ error: errorMessage(error) })),
      late,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Has the judge read the issue and records its verdict. A judge that throws or times out is logged; for a queued
 * run it records nothing (the next pass judges again), while a run a worker holds is about to start, so the
 * failure is recorded as a `ready` verdict with its error and the run is not held. When a concurrent pass recorded
 * the same version first, its verdict is the one used.
 */
async function judge(
  deps: SchedulerDeps,
  run: JudgedRun,
  head: string,
  mode: Active,
): Promise<ReadinessRecord | undefined> {
  const { title, body } = run.issue.value
  const answer = await answerWithin(
    deps.judge,
    readinessMessage({ repository: run.repository, issueNumber: run.issueNumber, title, body }),
    deps.judgeTimeoutMs ?? JUDGE_TIMEOUT_MS,
  )
  if ('error' in answer) {
    log('schedule_judge_failed', { taskId: run.taskId, error: answer.error })
    if (run.jobId !== null) return undefined
  }
  const detail =
    'error' in answer
      ? {
          verdict: 'ready' as const,
          missing: '',
          question: '',
          error: `the judge failed: ${answer.error}`,
        }
      : { ...parseReadiness(answer.response), costUsd: answer.cost }
  const id = await recordDecision(deps.db, {
    taskId: run.taskId,
    kind: 'readiness',
    mode,
    head,
    detail,
  })
  if (id !== undefined) return { ...detail, id }
  const recorded = await readRecordedReadiness(deps.db, [run.taskId])
  return recorded.get(readinessKey(run.taskId, head))
}

/** Has the drafter write the criteria of a `no_acceptance` verdict and stores them on its decision row. */
async function draftFor(
  deps: SchedulerDeps & { drafter: AcceptanceDrafter },
  run: JudgedRun,
  verdict: ReadinessRecord,
): Promise<ReadinessRecord> {
  const { title, body } = run.issue.value
  let detail: { draft: string[]; draftError?: string; draftCostUsd?: number }
  // Bounded like the judge: a worker's run waits for it, inside a lease it keeps renewing, so a drafter that never
  // answered held the worker and every run queued behind it (#1358).
  const answer = await answerWithin(
    deps.drafter,
    readinessMessage({ repository: run.repository, issueNumber: run.issueNumber, title, body }),
    deps.judgeTimeoutMs ?? JUDGE_TIMEOUT_MS,
    'the drafter',
  )
  if ('error' in answer) {
    log('schedule_draft_failed', { taskId: run.taskId, error: answer.error })
    detail = { draft: [], draftError: answer.error }
  } else {
    const read = parseCriteria(answer.response)
    detail = {
      draft: read.criteria,
      ...(read.error ? { draftError: read.error } : {}),
      draftCostUsd: answer.cost,
    }
  }
  await deps.db
    .update(schedulerDecision)
    .set({ detail: sql`${schedulerDecision.detail} || ${JSON.stringify(detail)}::jsonb` })
    .where(eq(schedulerDecision.id, verdict.id))
  return { ...verdict, draft: detail.draft }
}

/**
 * Writes a recorded draft into the issue in `auto`. `none`: there is no draft to write, or it could not be
 * written, and the owner is asked; `done`: written; `skip`: the issue changed or the write failed, so nothing is
 * asked about a version that is gone and the next pass judges what the issue is now.
 */
async function appliedDraft(
  deps: SchedulerDeps,
  run: JudgedRun,
  verdict: ReadinessRecord,
): Promise<'none' | 'done' | 'skip'> {
  if (!deps.issues || !verdict.draft || verdict.draft.length === 0) return 'none'
  try {
    const done = await applyAcceptance(
      { ...deps, issues: deps.issues, readIssue: deps.fetchIssue ?? fetchIssue },
      run,
      run.issue.value,
      verdict.draft,
    )
    if (done.drafted) return 'done'
    log('schedule_not_drafted', { taskId: run.taskId, reason: done.reason })
    return done.stale ? 'skip' : 'none'
  } catch (error) {
    log('schedule_draft_not_applied', { taskId: run.taskId, error: errorMessage(error) })
    return 'skip'
  }
}

/**
 * Holds back a blocked task whose blockers are issues, once a read of GitHub says one is still open. When
 * none is, there is nothing to wait for and the run goes on; a read that fails holds nothing and is logged.
 */
async function blockedByIssues(
  deps: SchedulerDeps,
  run: JudgedRun,
  verdict: ReadinessRecord,
): Promise<boolean> {
  const named = (verdict.blockedBy ?? []).flatMap((n) => {
    const ref = refOf(n)
    return ref ? [ref] : []
  })
  const refs = withoutOwn(named, { repository: run.repository, number: run.issueNumber })
  try {
    const open = await openAmong(deps, run.repository, refs)
    if (open.length === 0) return false
    const held = await blockTask(
      deps,
      run,
      open.map((r) => `${r.repository}#${r.number}`),
    )
    if (!held.blocked) log('schedule_not_blocked', { taskId: run.taskId, reason: held.reason })
    return held.blocked
  } catch (error) {
    log('schedule_block_failed', { taskId: run.taskId, error: errorMessage(error) })
    return false
  }
}

/** Judges one queued issue when its current body was not judged, and asks the owner in `auto` when needed. */
async function readinessOf(
  deps: SchedulerDeps,
  run: JudgedRun,
  recorded: Map<string, ReadinessRecord>,
  mode: Active,
  result: ScheduleResult,
): Promise<boolean> {
  const head = bodyHash(run.issue.value.title, run.issue.value.body)
  let verdict = recorded.get(readinessKey(run.taskId, head))
  if (readinessStep(verdict, mode) === 'judge') {
    verdict = await judge(deps, run, head, mode)
    if (!verdict) {
      result.failed += 1
      return false
    }
    result.judged += 1
  }
  if (
    deps.drafter &&
    verdict!.verdict === 'needs_refinement' &&
    refinementReason(verdict!) === 'no_acceptance' &&
    verdict!.draft === undefined &&
    verdict!.questionId === undefined
  ) {
    verdict = await draftFor({ ...deps, drafter: deps.drafter }, run, verdict!)
  }
  const step = readinessStep(verdict, mode)
  if (step === 'ask') {
    const drafted = await appliedDraft(deps, run, verdict!)
    if (drafted !== 'none') return false
  }
  if (step === 'block') return blockedByIssues(deps, run, verdict!)
  if (step !== 'ask') return false
  return askedOwner(deps, run, verdict!, result)
}

/**
 * Asks the owner the verdict's question. A question that could not be posted is logged and counted as failed for
 * this run alone: the run keeps its place, the pass goes on to the other runs and to the order, and the next pass
 * asks again.
 */
async function askedOwner(
  deps: SchedulerDeps,
  run: JudgedRun,
  verdict: ReadinessRecord,
  result: ScheduleResult,
): Promise<boolean> {
  try {
    const asked = await askOwner(deps, run, verdict, verdict.id)
    if (!asked.asked) log('schedule_not_asked', { taskId: run.taskId, reason: asked.reason })
    return asked.asked
  } catch (error) {
    log('schedule_ask_failed', { taskId: run.taskId, error: errorMessage(error) })
    result.failed += 1
    return false
  }
}

/**
 * The readiness of one run a worker holds, before it starts: the verdict recorded for the issue's current title
 * and body, or the judge's, and in `auto` the hold it calls for. True when the task is held back.
 */
export async function readinessOfHeldRun(
  deps: SchedulerDeps,
  run: JudgedRun & { jobId: null },
  mode: Active,
): Promise<boolean> {
  const recorded = await readRecordedReadiness(deps.db, [run.taskId])
  const result: ScheduleResult = { judged: 0, asked: 0, recorded: 0, moved: 0, failed: 0 }
  return readinessOf(deps, run, recorded, mode, result)
}

/** The readiness step: the tasks held back for the owner in this pass. */
async function readinessPass(
  deps: SchedulerDeps,
  runs: ReadRun[],
  mode: Active,
  result: ScheduleResult,
): Promise<Set<number>> {
  const candidates = runs.filter((r) => r.movable && r.firstRun)
  const recorded = await readRecordedReadiness(
    deps.db,
    candidates.map((r) => r.taskId),
  )
  const held = new Set<number>()
  for (const run of candidates) {
    if (await readinessOf(deps, run, recorded, mode, result)) held.add(run.taskId)
  }
  result.asked = held.size
  return held
}

/** The queued runs the order may move, with what their issues say about their place. */
export function entriesOf(runs: ReadRun[]): QueuedEntry[] {
  const unblocks = unblocksOf(runs.map((r) => ({ ...r, body: r.issue.value.body })))
  return runs
    .filter((r) => r.movable)
    .map((r) => ({
      jobId: r.jobId,
      taskId: r.taskId,
      repository: r.repository,
      issueNumber: r.issueNumber,
      priority: priorityOf(r.issue.value.labels),
      bug: isBug(r.issue.value.labels),
      unblocks: unblocks.get(r.taskId) ?? 0,
      continues: !r.firstRun,
      queuedAt: r.queuedAt,
      availableAt: r.availableAt,
    }))
}

const orderDetail = (p: Placement, applied: boolean) => ({
  position: p.position,
  from: p.from.toISOString(),
  to: p.to.toISOString(),
  moved: p.moved,
  applied,
  priority: p.entry.priority,
  bug: p.entry.bug,
  unblocks: p.entry.unblocks,
})

/** The order step: the runs sorted, the moved ones written in `auto`, and each new place recorded. */
async function orderPass(
  deps: SchedulerDeps,
  runs: ReadRun[],
  mode: Active,
  result: ScheduleResult,
): Promise<void> {
  const placements = planOrder(entriesOf(runs))
  const last = await readRecordedOrders(
    deps.db,
    placements.map((p) => p.entry.taskId),
  )
  const written =
    mode === 'auto'
      ? await applyOrder(
          deps.db,
          placements.filter((p) => p.moved),
        )
      : new Set()
  result.moved = written.size
  for (const p of orderToRecord(placements, last, mode)) {
    await recordDecision(deps.db, {
      taskId: p.entry.taskId,
      kind: 'order',
      mode,
      head: orderHead(p),
      detail: orderDetail(p, written.has(p.entry.jobId)),
    })
    result.recorded += 1
  }
}

/**
 * One pass: readiness for the newly queued issues, then the order of what stays queued, each step in its own
 * mode. A step that is `off` does nothing; both off read nothing.
 */
export async function schedule(
  deps: SchedulerDeps,
  modes: SchedulerModes,
): Promise<ScheduleResult> {
  const result: ScheduleResult = { judged: 0, asked: 0, recorded: 0, moved: 0, failed: 0 }
  if (passIsOff(modes)) return result
  const queue = await readQueue(deps)
  for (const run of queue.filter((r) => !r.issue.read)) {
    log('schedule_issue_unread', { taskId: run.taskId, issue: run.issue })
    result.failed += 1
  }
  const runs = queue.filter(isRead)
  const held =
    modes.readiness === 'off'
      ? new Set<number>()
      : await readinessPass(deps, runs, modes.readiness, result)
  if (modes.order === 'off') return result
  await orderPass(
    deps,
    runs.filter((r) => !held.has(r.taskId)),
    modes.order,
    result,
  )
  return result
}

/** The lock that keeps two passes of the scheduler from running at once, on any process. */
const PASS_LOCK = 'schedule'

/**
 * Runs `work` only when no other pass holds the scheduler's lock, which it holds on one connection of the
 * pool for the whole pass. Returns undefined when another pass is running.
 */
export async function alone<T>(
  pool: Pick<Pool, 'connect'>,
  work: () => Promise<T>,
): Promise<T | undefined> {
  const client = await pool.connect()
  try {
    const taken = await client.query<{ taken: boolean }>(
      'select pg_try_advisory_lock(hashtext($1)) as taken',
      [PASS_LOCK],
    )
    if (!taken.rows[0]?.taken) return undefined
    try {
      return await work()
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', [PASS_LOCK])
    }
  } finally {
    client.release()
  }
}
