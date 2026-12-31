import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm'

import { buildCommit } from '../factory/build-identity'
import type { Database } from '../db'
import {
  agentMessage,
  agentRun,
  agentSession,
  changePlan,
  coordinatorAction,
  decision,
  delivery,
  evidence,
  evidenceArtifact,
  testProof,
  finding,
  question,
  releaseWait,
  repository,
  review,
  selfDeployAttempt,
  stageEvent,
  task,
  watch,
} from '../db/schema'
import {
  DEFAULT_LEAD_TIME,
  leadTimeOf,
  limitsFor,
  type LeadTime,
  type LeadTimeLimits,
} from '../../shared/lead-time'
import { failedChecksOf, failureExcerpt } from '../../shared/failed-checks'
import { ofLatestVerification } from '../factory/artifacts'
import { assistantProviderItem } from '../factory/doctor'
import { openRouterFacts } from '../factory/openrouter-health'
import { readRefusals } from '../factory/assist-provider'
import { CHECK_WORKERS } from '../factory/queue-stall'
import { readFacts, totalAdded, totalRemoved } from '../factory/change-size'
import { readRisk } from '../factory/risk'
import { retryAt } from '../factory/auto-retry'
import { CONFLICT_NOTE_OPENING } from '../factory/merge-base'
import { revertSentence, supersededBy } from '../factory/red-watch'
import { FREE_BASE_RUNS, outcome } from '../factory/transitions'
import { guideAvailability } from './guide-availability'
import { openTerminalOf } from '../factory/terminal-lock'
import { integrationBranch } from '../factory/branches'
import { baseHoldOf, deliveredAsPullRequest } from '../factory/await-ci'
import { ciOf, readPullRequestCi } from '../factory/pull-request-ci'
import { pendingSendBack } from '../factory/send-back'
import { cardAgent, STEP_STAGES, type ReportedModels, type StepEvent } from './card-agent'
import { headChecks, issueFactsOf } from './card-issue'
import { readEvaluations } from './evaluation-view'
import { EMPTY_QUEUE, queueViews } from './queue-view'
import { returnedOf } from './returned'
import {
  columnOf,
  retryableFailure,
  WORKER_STOPPED,
  type ChangePlanView,
  type CoordinatorActionView,
  type DecisionView,
  type Retryable,
  type DeliveryView,
  type ReleaseWaitView,
  type CostGroup,
  type EvidenceView,
  type TestProofView,
  type FindingView,
  type HealthReport,
  type SelfDeployView,
  type MessageView,
  type TerminalView,
  type RunView,
  type FailedCheckView,
  type InboxItem,
  type AssistProviderRefusal,
  type QueueAlert,
  type QuestionView,
  type ReviewView,
  type RiskAssessment,
  type SecurityReviewView,
  type Stage,
  type CockpitTasks,
  type TaskCard,
  type TaskDetail,
  type TimelineEvent,
  type WatchView,
  RoleModels,
} from '../../shared/panel'

type TaskRow = typeof task.$inferSelect

/**
 * The columns of `stage_event` with the table's name in front. Drizzle writes a column of a query over one
 * table as a bare name, and inside a subquery over the same table under an alias a bare `task_id` is the
 * alias's own column: the comparison would be true for every row, and the count would follow the events of
 * every task instead of this one's.
 */
const OUTER = {
  id: sql.raw('"stage_event"."id"'),
  taskId: sql.raw('"stage_event"."task_id"'),
  stage: sql.raw('"stage_event"."stage"'),
  detail: sql.raw('"stage_event"."detail"'),
  at: sql.raw('"stage_event"."at"'),
}

/** How long a run that failed on the network, before any agent ran, stays free. No outage lasts longer. */
const NETWORK_FREE_SPAN = sql.raw("interval '1 hour'")

/**
 * Per task, in a query grouped by `stage_event.task_id`: the automatic runs since a person last started it.
 * A person's retry starts the count over. A run that failed right after entering the sandbox stage, before
 * any agent ran, is not counted when it was a rework (nothing of the work was attempted) or when the network
 * dropped ("fetch failed": an outage is not the work failing, and waiting is what fixes it), but only within
 * `NETWORK_FREE_SPAN` of the first run of that streak: a failure that outlasts any outage counts, so it ends
 * in a person's hands.
 *
 * A retry after a deploy interruption or a check of a `Blocked by` issue never counts. Also left out
 * are runs that only bring the integration branch into the work (#350): a
 * send-back for a conflict, or a merge of the base with no agent, after CI blamed the base or the coordinator
 * asked, up to `FREE_BASE_RUNS`. Past those, each such run counts, so a conflict that never resolves still
 * reaches a person.
 */
export function automaticRunsSincePerson() {
  const network = sql`coalesce(f.detail->>'error', '') ilike '%fetch failed%'`
  // When the network streak this run belongs to began: its first event (an intake, a sandbox or a failure) since
  // the last thing that was not a network failure (work that ran, another kind of failure) and since a person
  // last started the task. A failure counts too, so a streak with no intake of its own still has a start.
  const streakStart = sql`(select min(q.at) from stage_event q where q.task_id = ${OUTER.taskId} and q.id <= ${OUTER.id} and q.id > coalesce((select max(b.id) from stage_event b where b.task_id = ${OUTER.taskId} and b.id < ${OUTER.id} and (b.stage not in ('intake', 'sandbox', 'failed') or (b.stage = 'failed' and coalesce(b.detail->>'error', '') not ilike '%fetch failed%'))), 0) and q.id >= coalesce((select max(p.id) from stage_event p where p.task_id = ${OUTER.taskId} and p.id < ${OUTER.id} and p.stage = 'intake' and (p.detail->>'automatic') is distinct from 'true' and (p.detail->>'withdrawn') is distinct from 'true'), 0))`
  const free = sql`(${network} and ${OUTER.at} - ${streakStart} < ${NETWORK_FREE_SPAN}) or (not ${network} and (${OUTER.detail}->>'decision') is not distinct from 'request_changes')`
  const counted = sql`${OUTER.stage} = 'intake' and ${OUTER.detail}->>'automatic' = 'true' and ${OUTER.id} > coalesce((select max(i.id) from stage_event i where i.task_id = ${OUTER.taskId} and i.stage = 'intake' and (i.detail->>'automatic') is distinct from 'true' and (i.detail->>'withdrawn') is distinct from 'true'), 0) and not exists (select 1 from stage_event s where s.task_id = ${OUTER.taskId} and s.stage = 'sandbox' and s.id = (select min(n.id) from stage_event n where n.task_id = ${OUTER.taskId} and n.id > ${OUTER.id}) and (select f.stage = 'failed' and (${free}) from stage_event f where f.id = (select min(x.id) from stage_event x where x.task_id = ${OUTER.taskId} and x.id > s.id)))`
  // The event just before this intake: the failure a retry starts from, when it is one.
  const blocked = sql`case when jsonb_typeof(b.detail->'blockedBy') = 'array' then jsonb_array_length(b.detail->'blockedBy') > 0 else false end`
  // Match retryableFailure's deploy evidence, including the positive safe integer check.
  const attempt = sql`case when jsonb_typeof(b.detail->'deployAttemptId') = 'number' then (b.detail->>'deployAttemptId')::numeric end`
  const deploy = sql`b.detail->>'error' = ${WORKER_STOPPED} and b.detail->>'job' in ('run-task', 'resume-task')
    and ${attempt} between 1 and ${Number.MAX_SAFE_INTEGER} and trunc(${attempt}) = ${attempt}`
  const exempt = sql`coalesce((select b.stage = 'failed' and (${blocked} or (${deploy})) from stage_event b where b.id = (select max(p.id) from stage_event p where p.task_id = ${OUTER.taskId} and p.id < ${OUTER.id})), false)`
  const baseOnly = sql`((${OUTER.detail}->>'mergeBase') is not distinct from 'true' or left(coalesce(${OUTER.detail}->>'note', ''), ${CONFLICT_NOTE_OPENING.length}::int) = ${CONFLICT_NOTE_OPENING})`
  const own = sql`count(*) filter (where ${counted} and not ${exempt} and not ${baseOnly})`
  const merges = sql`count(*) filter (where ${counted} and not ${exempt} and ${baseOnly})`
  return sql<number>`(${own} + greatest(0, ${merges} - ${FREE_BASE_RUNS}::int))`
}

const iso = (date: Date) => date.toISOString()

/** Whether a failed task runs again on its own and when, from its last failure. */
function nextRun(
  failure: { detail: unknown; at: Date } | undefined,
  automaticRetries: number,
): { retryable: Retryable; at: Date } | null {
  if (!failure) return null
  const detail = (failure.detail ?? {}) as Record<string, unknown>
  const retryable = retryableFailure(detail)
  const at = retryAt({
    retryable,
    failedAt: new Date(failure.at),
    resumesAt: typeof detail.resumesAt === 'string' ? detail.resumesAt : undefined,
    resetsAt: typeof detail.resetsAt === 'string' ? detail.resetsAt : undefined,
    automaticRetries,
    blockedCheckedAt:
      typeof detail.blockedCheckedAt === 'string' ? detail.blockedCheckedAt : undefined,
  })
  return at ? { retryable, at } : null
}

/**
 * Cards for the given tasks: what the board shows. The attempts, the last activity and whether a
 * person approved the current commit come from three small aggregates instead of one query per task.
 */
async function cards(db: Database, rows: TaskRow[]): Promise<TaskCard[]> {
  if (rows.length === 0) return []
  const ids = rows.map((r) => r.id)
  // A verify event of the current run. The checks can run more than once in an attempt (an integration
  // merge or a fix round checks again), so the attempts are the highest one those events name, as the
  // timeline labels them (#1651); events from before the attempt was stored count one each.
  const currentRunVerify = sql`${OUTER.stage} = 'verify' and ${OUTER.id} > coalesce((select max(i.id) from stage_event i where i.task_id = ${OUTER.taskId} and i.stage = 'intake' and (i.detail->>'kept') is distinct from 'true' and (i.detail->>'withdrawn') is distinct from 'true'), 0)`
  const activity = await db
    .select({
      taskId: stageEvent.taskId,
      last: sql<Date>`max(${stageEvent.at})`,
      // The last delivery: a task sent back after one is delivered again when it is done again.
      delivered: sql<Date | null>`max(${stageEvent.at}) filter (where ${stageEvent.stage} = 'done')`,
      // Only the current run's: a retry starts again at attempt 1 with a new intake, so the checks of
      // the runs before it are not attempts of this one. An automatic retry that kept the work (`kept`) is the
      // same run again, so the checks before it still count.
      verifies: sql<number>`coalesce(max(case when ${OUTER.detail}->>'attempt' ~ '^[0-9]+$' then (${OUTER.detail}->>'attempt')::int end) filter (where ${currentRunVerify}), count(*) filter (where ${currentRunVerify}))`,
      automatic: automaticRunsSincePerson(),
    })
    .from(stageEvent)
    .where(inArray(stageEvent.taskId, ids))
    .groupBy(stageEvent.taskId)
  const approvals = await db
    .select({ taskId: decision.taskId, sha: decision.sha })
    .from(decision)
    .where(inArray(decision.taskId, ids))
    .orderBy(asc(decision.id))
  const delivered = await db
    .select()
    .from(delivery)
    .where(inArray(delivery.taskId, ids))
    .orderBy(asc(delivery.id))
  const watched = await db.select().from(watch).where(inArray(watch.taskId, ids))
  const releases = await db
    .select()
    .from(releaseWait)
    .where(inArray(releaseWait.taskId, ids))
    .orderBy(asc(releaseWait.id))
  const failures = await db
    .selectDistinctOn([stageEvent.taskId], {
      taskId: stageEvent.taskId,
      detail: stageEvent.detail,
      at: stageEvent.at,
    })
    .from(stageEvent)
    .where(and(inArray(stageEvent.taskId, ids), eq(stageEvent.stage, 'failed')))
    .orderBy(stageEvent.taskId, desc(stageEvent.id))
  const lastFailure = new Map(failures.map((f) => [f.taskId, f]))
  const byTask = new Map(activity.map((a) => [a.taskId, a]))
  const { holds, ownMerge } = await baseHolds(db, rows)
  const returns = await returnsFromDone(db, rows)
  const queues = await queueViews(
    db,
    rows.filter((r) => r.stage === 'intake').map((r) => r.id),
  )
  const steps = await stepEvents(db, ids)
  const models = await reportedModels(db, ids)
  const changes = await changeSizes(db, ids)
  const risks = await latestRisks(db, ids)
  const limits = await leadTimeLimits(db, rows)
  const issues = await issueFactsOf(db, rows)
  const checks = await headChecks(db, ids)
  const ci = await readPullRequestCi(db, ids)
  const evaluations = await readEvaluations(db)
  const now = new Date()
  return rows.map((r) => {
    const seen = byTask.get(r.id)
    const again =
      r.stage === 'failed' ? nextRun(lastFailure.get(r.id), Number(seen?.automatic ?? 0)) : null
    const kinds = approvals.filter((a) => a.taskId === r.id)
    return {
      id: r.id,
      repository: r.repository,
      issueNumber: r.issueNumber,
      displayIdentifier: r.source === 'linear' ? r.displayIdentifier : null,
      title: r.issueTitle,
      stage: r.stage as Stage,
      column: columnOf(r.stage as Stage, again?.retryable ?? null, {
        resolved: r.resolvedSha !== null,
        integrated: r.mergedSha !== null,
      }),
      pullRequestUrl: r.pullRequestUrl,
      headSha: r.headSha,
      costUsd: r.costUsd,
      attempts: Number(seen?.verifies ?? 0),
      createdAt: iso(r.createdAt),
      updatedAt: iso(new Date(seen?.last ?? r.createdAt)),
      leadTime: leadTimeOfCard(r, seen?.delivered ?? null, now, limits),
      approved: r.headSha !== null && kinds.some((k) => k.sha === r.headSha),
      integrated: r.mergedSha !== null,
      // A repository that keeps the merge waits for it, not for CI to merge it (#1550).
      waitingForChecks: r.awaitingCiSha !== null && !ownMerge.has(r.id),
      waitingForMerge: ownMerge.has(r.id),
      ci: ciOf(ci.get(r.id), r),
      waitingOnBase: holds.get(r.id) ?? null,
      change: changes.get(r.id) ?? null,
      risk: risks.get(r.id) ?? null,
      returned: returns.get(r.id) ?? null,
      queue: r.stage === 'intake' ? (queues.get(r.id) ?? EMPTY_QUEUE) : null,
      evaluation: evaluations.get(r.id) ?? null,
      resolved: r.resolvedSha !== null,
      retryable: again?.retryable ?? null,
      retryAt: again?.at.toISOString() ?? null,
      preRelease: lastDelivery(delivered, r, 'prerelease'),
      release: lastDelivery(delivered, r, 'release'),
      mainRed: watched.some((w) => w.taskId === r.id && w.status === 'red' && !w.acknowledgedAt),
      releaseWait: lastReleaseWait(releases, r),
      ...cardAgent(r.stage as Stage, steps.get(r.id) ?? [], models.get(r.id)),
      labels: issues.get(r.id)?.labels ?? [],
      origin: issues.get(r.id)?.origin ?? 'person',
      checks: checks.get(r.id) ?? null,
    }
  })
}

/**
 * The size of each task's change at its latest approved commit, from the `merge`, `done` or `handoff` event that carries it.
 * A task from before the size was measured has none, which is not a change of zero lines.
 */
async function changeSizes(
  db: Database,
  ids: number[],
): Promise<Map<number, { added: number; removed: number; files: number }>> {
  const events = await db
    .selectDistinctOn([stageEvent.taskId], { taskId: stageEvent.taskId, detail: stageEvent.detail })
    .from(stageEvent)
    .where(
      and(
        inArray(stageEvent.taskId, ids),
        inArray(stageEvent.stage, ['merge', 'done', 'handoff']),
        sql`${stageEvent.detail} -> 'change' is not null`,
      ),
    )
    .orderBy(stageEvent.taskId, desc(stageEvent.id))
  const out = new Map<number, { added: number; removed: number; files: number }>()
  for (const e of events) {
    const facts = readFacts((e.detail as Record<string, unknown> | null)?.change)
    if (facts) {
      out.set(e.taskId, {
        added: totalAdded(facts),
        removed: totalRemoved(facts),
        files: facts.files,
      })
    }
  }
  return out
}

/**
 * The risk of each task's change at its latest approved commit (#470), from the `merge`, `done` or `handoff` event that
 * carries it. A task from before it was recorded has none.
 */
async function latestRisks(db: Database, ids: number[]): Promise<Map<number, RiskAssessment>> {
  const events = await db
    .selectDistinctOn([stageEvent.taskId], { taskId: stageEvent.taskId, detail: stageEvent.detail })
    .from(stageEvent)
    .where(
      and(
        inArray(stageEvent.taskId, ids),
        inArray(stageEvent.stage, ['merge', 'done', 'handoff']),
        sql`${stageEvent.detail} -> 'risk' is not null`,
      ),
    )
    .orderBy(stageEvent.taskId, desc(stageEvent.id))
  const out = new Map<number, RiskAssessment>()
  for (const e of events) {
    const risk = readRisk((e.detail as Record<string, unknown> | null)?.risk)
    if (risk) out.set(e.taskId, risk)
  }
  return out
}

/** The stages in which a task is delivered, so its lead time stopped at its last `done`. */
const DELIVERED: readonly string[] = ['done', 'released']

/** Each repository's lead time limits, the factory's default where it set none. */
async function leadTimeLimits(db: Database, rows: TaskRow[]): Promise<Map<string, LeadTimeLimits>> {
  const names = [...new Set(rows.map((r) => r.repository))]
  const set = await db
    .select({
      fullName: repository.fullName,
      atRiskMinutes: repository.leadTimeAtRiskMinutes,
      overdueMinutes: repository.leadTimeOverdueMinutes,
    })
    .from(repository)
    .where(inArray(repository.fullName, names))
  const byName = new Map(set.map((r) => [r.fullName, r]))
  return new Map(
    names.map((name) => {
      const own = byName.get(name)
      return [
        name,
        limitsFor({
          atRiskMinutes: own?.atRiskMinutes ?? null,
          overdueMinutes: own?.overdueMinutes ?? null,
        }),
      ]
    }),
  )
}

/** A card's lead time: none for a cancelled task, stopped at the last delivery for a delivered one. */
function leadTimeOfCard(
  r: TaskRow,
  delivered: Date | string | null,
  now: Date,
  limits: Map<string, LeadTimeLimits>,
): LeadTime | null {
  if (r.stage === 'cancelled') return null
  const deliveredAt = DELIVERED.includes(r.stage) && delivered ? new Date(delivered) : null
  return leadTimeOf(
    { startedAt: r.createdAt, deliveredAt, now },
    limits.get(r.repository) ?? DEFAULT_LEAD_TIME,
  )
}

/** The latest event of each step stage (plan, build, review, verify) of every task, by task. */
async function stepEvents(db: Database, ids: number[]): Promise<Map<number, StepEvent[]>> {
  const latest = await db
    .selectDistinctOn([stageEvent.taskId, stageEvent.stage], {
      taskId: stageEvent.taskId,
      id: stageEvent.id,
      stage: stageEvent.stage,
      detail: stageEvent.detail,
    })
    .from(stageEvent)
    .where(and(inArray(stageEvent.taskId, ids), inArray(stageEvent.stage, [...STEP_STAGES])))
    .orderBy(stageEvent.taskId, stageEvent.stage, desc(stageEvent.id))
  const byTask = new Map<number, StepEvent[]>()
  for (const { taskId, ...event } of latest) {
    byTask.set(taskId, [...(byTask.get(taskId) ?? []), event])
  }
  return byTask
}

/** A model an agent named, as opposed to no record or the word the factory writes for no choice. */
const NAMED_MODEL = and(isNotNull(agentRun.model), ne(agentRun.model, 'default'))

/** The model each agent reported on its latest pass on each task, by task and by the agent's name. */
async function reportedModels(db: Database, ids: number[]): Promise<Map<number, ReportedModels>> {
  const latest = await db
    .selectDistinctOn([agentRun.taskId, agentRun.harness], {
      taskId: agentRun.taskId,
      harness: agentRun.harness,
      model: agentRun.model,
    })
    .from(agentRun)
    .where(and(inArray(agentRun.taskId, ids), NAMED_MODEL))
    .orderBy(agentRun.taskId, agentRun.harness, desc(agentRun.id))
  const byTask = new Map<number, Map<string, string>>()
  for (const row of latest) {
    if (row.taskId === null || row.model === null) continue
    const models = byTask.get(row.taskId) ?? new Map<string, string>()
    byTask.set(row.taskId, models.set(row.harness, row.model))
  }
  return byTask
}

/**
 * The model each agent reported on its latest pass of a task in each role, for a role the owner chose no model for. A role
 * that never ran, or whose agent names no model, has none.
 */
export async function roleModels(db: Database): Promise<RoleModels> {
  const latest = await db
    .selectDistinctOn([agentRun.role, agentRun.harness], {
      role: agentRun.role,
      harness: agentRun.harness,
      model: agentRun.model,
    })
    .from(agentRun)
    .where(and(NAMED_MODEL, isNotNull(agentRun.taskId)))
    .orderBy(agentRun.role, agentRun.harness, desc(agentRun.at), desc(agentRun.id))
  // A pass may have a role the owner chooses no agent for (a code session): it has no row on the crew.
  const models: Partial<Record<string, Record<string, string>>> = {}
  for (const row of latest)
    if (row.model !== null) (models[row.role] ??= {})[row.harness] = row.model
  return models as RoleModels
}

/**
 * Each task that went back from `done` and has not reached it again: the first event after its last `done`, read
 * by `returnedOf` with that `done`'s detail. A task delivered now is not read.
 */
async function returnsFromDone(db: Database, rows: TaskRow[]) {
  const back = new Map<number, NonNullable<TaskCard['returned']>>()
  const ids = rows.filter((r) => !DELIVERED.includes(r.stage)).map((r) => r.id)
  if (ids.length === 0) return back
  const lastDone = db
    .select({ taskId: stageEvent.taskId, id: sql<number>`max(${stageEvent.id})`.as('done_id') })
    .from(stageEvent)
    .where(and(inArray(stageEvent.taskId, ids), eq(stageEvent.stage, 'done')))
    .groupBy(stageEvent.taskId)
    .as('last_done')
  const leaving = await db
    .selectDistinctOn([stageEvent.taskId], {
      taskId: stageEvent.taskId,
      stage: stageEvent.stage,
      detail: stageEvent.detail,
      at: stageEvent.at,
      doneDetail: sql<unknown>`(select d.detail from stage_event d where d.id = ${lastDone.id})`,
    })
    .from(stageEvent)
    .innerJoin(lastDone, eq(lastDone.taskId, stageEvent.taskId))
    .where(gt(stageEvent.id, lastDone.id))
    .orderBy(stageEvent.taskId, asc(stageEvent.id))
  for (const event of leaving) {
    const returned = returnedOf(event, event.doneDetail)
    if (returned) back.set(event.taskId, returned)
  }
  return back
}

/**
 * The hold a red integration branch puts on each task that waits for its checks, on its latest `done` event, and the
 * waiting tasks that event says were handed to a repository that keeps the merge (`ownMerge`, #1550).
 */
async function baseHolds(db: Database, rows: TaskRow[]) {
  const waiting = rows.filter((r) => r.stage === 'done' && r.awaitingCiSha !== null)
  const holds = new Map<number, NonNullable<TaskCard['waitingOnBase']>>()
  const ownMerge = new Set<number>()
  if (waiting.length === 0) return { holds, ownMerge }
  const events = await db
    .selectDistinctOn([stageEvent.taskId], { taskId: stageEvent.taskId, detail: stageEvent.detail })
    .from(stageEvent)
    .where(
      and(
        inArray(
          stageEvent.taskId,
          waiting.map((r) => r.id),
        ),
        eq(stageEvent.stage, 'done'),
      ),
    )
    .orderBy(stageEvent.taskId, desc(stageEvent.id))
  const configs = await db
    .select({ fullName: repository.fullName, baseBranch: repository.baseBranch })
    .from(repository)
    .where(inArray(repository.fullName, [...new Set(waiting.map((r) => r.repository))]))
  const detail = new Map(events.map((e) => [e.taskId, e.detail]))
  for (const r of waiting) {
    if (deliveredAsPullRequest(detail.get(r.id))) ownMerge.add(r.id)
    const hold = baseHoldOf(detail.get(r.id), r.awaitingCiSha)
    if (!hold) continue
    const config = configs.find((c) => c.fullName === r.repository)
    holds.set(r.id, {
      branch: integrationBranch(config ?? {}),
      checks: hold.checks,
      since: hold.since,
    })
  }
  return { holds, ownMerge }
}

/** The latest release of a task that waits for checks or was refused, while the task is not released. */
function lastReleaseWait(
  rows: (typeof releaseWait.$inferSelect)[],
  t: TaskRow,
): ReleaseWaitView | null {
  const last = rows.filter((w) => w.taskId === t.id).at(-1)
  if (!last || last.status === 'merged' || t.stage !== 'done') return null
  return {
    status: last.status,
    pullRequestUrl: last.pullRequestUrl,
    checks: last.checks,
    reason: last.detail,
  }
}

type DeliveryRow = typeof delivery.$inferSelect

/**
 * The latest delivery of a kind for a task. Before an integration a pre-release counts for the commit
 * the task is at; after it, the tag is on the pre-release branch, at a commit of its own.
 */
function lastDelivery(rows: DeliveryRow[], t: TaskRow, kind: 'prerelease' | 'release') {
  const mine = rows.filter(
    (d) =>
      d.taskId === t.id &&
      d.kind === kind &&
      (kind === 'release' || t.mergedSha !== null || d.sha === t.headSha),
  )
  const last = mine.at(-1)
  return last ? { tag: last.tag, url: last.url } : null
}

/**
 * Every task on the board, newest activity first. A cancelled task is left off: its issue was closed or lost
 * the `factory` label, so nobody has anything to do with it, and the issue keeps its story.
 */
export async function listTasks(db: Database): Promise<TaskCard[]> {
  const rows = await db
    .select()
    .from(task)
    .where(ne(task.stage, 'cancelled'))
    .orderBy(desc(task.id))
  return (await cards(db, rows)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/**
 * A delivered task as the Cockpit groups it (`stateOf` in `app/lib/cockpit.ts`): released, or done with its work
 * integrated or found resolved. A done task that waits for the checks of its integration branch can be held by a
 * red base, which the Cockpit shows apart, so it is not counted delivered here.
 */
const deliveredTask = sql`(${task.stage} = 'released' or (${task.stage} = 'done' and (${task.mergedSha} is not null or ${task.resolvedSha} is not null) and ${task.awaitingCiSha} is null))`

/**
 * The Cockpit's tasks (#1967): every task that is neither cancelled nor delivered, the `delivered` delivered ones
 * with the latest activity, and the count of every delivered task. `listTasks` builds a card for each task the
 * factory ever had, a megabyte once most of them are delivered, while the Cockpit lists six of those.
 */
export async function listCockpitTasks(db: Database, delivered: number): Promise<CockpitTasks> {
  const open = await db
    .select()
    .from(task)
    .where(and(ne(task.stage, 'cancelled'), sql`not ${deliveredTask}`))
  const lastActivity = sql`coalesce((select max(e.at) from stage_event e where e.task_id = ${task.id}), ${task.createdAt})`
  const latest =
    delivered > 0
      ? await db
          .select()
          .from(task)
          .where(deliveredTask)
          .orderBy(desc(lastActivity), desc(task.id))
          .limit(delivered)
      : []
  const [total] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(task)
    .where(deliveredTask)
  const tasks = (await cards(db, [...open, ...latest])).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  )
  return { tasks, deliveredTotal: Number(total?.n ?? 0) }
}

/**
 * The failed tasks, newest activity first, as `listTasks` shows them. The retry passes read only these, so a
 * pass does not aggregate every task that ended long ago (#882).
 */
export async function listFailedTasks(db: Database): Promise<TaskCard[]> {
  const rows = await db.select().from(task).where(eq(task.stage, 'failed')).orderBy(desc(task.id))
  return (await cards(db, rows)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/**
 * The last stage event of each task, in one query whatever the number of tasks (#882). A task with no event
 * has no entry.
 */
export async function lastStageEvents(
  db: Database,
  taskIds: number[],
): Promise<Map<number, typeof stageEvent.$inferSelect>> {
  if (taskIds.length === 0) return new Map()
  const rows = await db
    .selectDistinctOn([stageEvent.taskId])
    .from(stageEvent)
    .where(inArray(stageEvent.taskId, taskIds))
    .orderBy(stageEvent.taskId, desc(stageEvent.id))
  return new Map(rows.map((r) => [r.taskId, r]))
}

/** The cancelled tasks, newest activity first, for the board's last lane: `listTasks` leaves them off. */
export async function listCancelled(db: Database): Promise<TaskCard[]> {
  const rows = await db.select().from(task).where(eq(task.stage, 'cancelled'))
  return (await cards(db, rows)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

type ActionRow = typeof coordinatorAction.$inferSelect

const draftText = (draft: unknown): string | null => {
  if (draft === null || draft === undefined) return null
  return typeof draft === 'string' ? draft : JSON.stringify(draft, null, 2)
}

const actionView = (a: ActionRow, owner: TaskRow): CoordinatorActionView => ({
  id: a.id,
  taskId: a.taskId,
  repository: owner.repository,
  issueNumber: owner.issueNumber,
  displayIdentifier: owner.source === 'linear' ? owner.displayIdentifier : null,
  title: owner.issueTitle,
  exceptionKind: a.exceptionKind,
  action: a.action,
  outcome: a.outcome,
  reason: a.reason,
  draft: draftText(a.draft),
  at: iso(a.at),
})

/** A page of the coordinator's decisions: `more` says there are older ones after the last. */
export type CoordinatorPage = { actions: CoordinatorActionView[]; more: boolean }

/**
 * The coordinator's decisions across tasks, newest first, all of them or only those with one outcome, a page
 * at a time: `before` is the id of the last decision the reader has, so a decision recorded meanwhile moves
 * nothing. The id grows with each decision, so it is the order they were made in.
 */
export async function coordinatorActions(
  db: Database,
  outcome?: ActionRow['outcome'],
  before?: number,
  limit = 50,
): Promise<CoordinatorPage> {
  const rows = await db
    .select({ action: coordinatorAction, owner: task })
    .from(coordinatorAction)
    .innerJoin(task, eq(task.id, coordinatorAction.taskId))
    .where(
      and(
        outcome ? eq(coordinatorAction.outcome, outcome) : undefined,
        before === undefined ? undefined : lt(coordinatorAction.id, before),
      ),
    )
    .orderBy(desc(coordinatorAction.id))
    .limit(limit + 1)
  return {
    actions: rows.slice(0, limit).map((r) => actionView(r.action, r.owner)),
    more: rows.length > limit,
  }
}

const OUTCOMES = ['pass', 'rework', 'handoff'] as const
const VERDICTS = ['approve', 'changes', 'invalid'] as const
const str = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null

/** The security review a `review` stage event records once it ended (it has a verdict), or nothing. */
function securityReviewOf(e: typeof stageEvent.$inferSelect): SecurityReviewView | undefined {
  const d = (e.detail ?? {}) as Record<string, unknown>
  const verdict = VERDICTS.find((v) => v === d.verdict)
  const outcome = OUTCOMES.find((o) => o === d.outcome)
  if (e.stage !== 'review' || d.step !== 'security' || !verdict || !outcome) return undefined
  return {
    id: e.id,
    round: typeof d.attempt === 'number' ? d.attempt : 1,
    sha: str(d.sha) ?? '',
    harness: str(d.harness),
    model: str(d.model),
    effort: str(d.effort),
    verdict,
    outcome,
    summary: str(d.summary) ?? '',
    findings: Array.isArray(d.findings) ? (d.findings as SecurityReviewView['findings']) : [],
    at: iso(e.at),
  }
}

export async function taskDetail(db: Database, id: number): Promise<TaskDetail | undefined> {
  const [row] = await db.select().from(task).where(eq(task.id, id))
  if (!row) return undefined
  const [card] = await cards(db, [row])
  const stored = await db
    .select({
      id: evidenceArtifact.id,
      evidenceId: evidenceArtifact.evidenceId,
      path: evidenceArtifact.path,
      contentType: evidenceArtifact.contentType,
      sizeBytes: evidenceArtifact.sizeBytes,
    })
    .from(evidenceArtifact)
    .where(eq(evidenceArtifact.taskId, id))
    .orderBy(asc(evidenceArtifact.id))
  const [
    events,
    checks,
    reviews,
    questions,
    decisions,
    deliveries,
    watches,
    runs,
    plans,
    actions,
    messages,
    proofs,
  ] = await Promise.all([
    db.select().from(stageEvent).where(eq(stageEvent.taskId, id)).orderBy(asc(stageEvent.id)),
    db.select().from(evidence).where(eq(evidence.taskId, id)).orderBy(asc(evidence.id)),
    db.select().from(review).where(eq(review.taskId, id)).orderBy(asc(review.id)),
    db.select().from(question).where(eq(question.taskId, id)).orderBy(asc(question.id)),
    db.select().from(decision).where(eq(decision.taskId, id)).orderBy(asc(decision.id)),
    db.select().from(delivery).where(eq(delivery.taskId, id)).orderBy(asc(delivery.id)),
    db.select().from(watch).where(eq(watch.taskId, id)).orderBy(asc(watch.id)),
    db.select().from(agentRun).where(eq(agentRun.taskId, id)).orderBy(asc(agentRun.id)),
    db.select().from(changePlan).where(eq(changePlan.taskId, id)).orderBy(asc(changePlan.id)),
    db
      .select()
      .from(coordinatorAction)
      .where(eq(coordinatorAction.taskId, id))
      .orderBy(desc(coordinatorAction.id)),
    db.select().from(agentMessage).where(eq(agentMessage.taskId, id)).orderBy(asc(agentMessage.id)),
    db.select().from(testProof).where(eq(testProof.taskId, id)).orderBy(asc(testProof.id)),
  ])
  const kept = await db
    .select({ role: agentSession.role, harness: agentSession.harness })
    .from(agentSession)
    .where(eq(agentSession.taskId, id))
    .orderBy(asc(agentSession.id))
  const terminalOpen = (await openTerminalOf(db, id)) !== undefined
  const mayOpen = outcome({ ...row, terminalOpen }, 'open_terminal')
  const withdrawable = row.stage === 'intake' && (await pendingSendBack(db, id)) !== undefined
  const latest = questions.at(-1)
  const changes = outcome({ ...row, builderQuestion: latest }, 'request_changes')
  const shown = ofLatestVerification(checks, stored)
  return {
    task: card,
    sendBackPending: withdrawable,
    sendBackQuestionId:
      changes.kind === 'action' && changes.action === 'resume_with_changes'
        ? latest?.id
        : undefined,
    timeline: events.map((e): TimelineEvent => ({
      id: e.id,
      stage: e.stage as Stage,
      at: iso(e.at),
      detail: (e.detail ?? null) as Record<string, unknown> | null,
    })),
    evidence: checks.map((e): EvidenceView => ({
      omitted: e.omitted,
      artifacts: shown.filter((f) => f.evidenceId === e.id).map(({ evidenceId: _, ...f }) => f),
      id: e.id,
      name: e.name,
      command: e.command,
      sha: e.sha,
      passed: e.passed,
      exitCode: e.exitCode,
      timedOut: e.timedOut,
      durationMs: e.durationMs,
      output: e.output,
      at: iso(e.at),
    })),
    testProofs: proofs.map((p): TestProofView => ({
      id: p.id,
      sha: p.sha,
      outcome: p.outcome as TestProofView['outcome'],
      detail: p.detail,
      files: p.files,
      at: iso(p.at),
    })),
    reviews: reviews.map((r): ReviewView => ({
      id: r.id,
      round: r.round,
      sha: r.sha,
      reviewer: r.reviewer,
      verdict: r.verdict,
      summary: r.summary,
      findings: r.findings as ReviewView['findings'],
      at: iso(r.at),
    })),
    securityReviews: events.flatMap((e): SecurityReviewView[] => {
      const found = securityReviewOf(e)
      return found ? [found] : []
    }),
    plans: plans.map((p): ChangePlanView => ({
      id: p.id,
      baseSha: p.baseSha,
      harness: p.harness,
      ...(p.plan as Omit<ChangePlanView, 'id' | 'baseSha' | 'harness' | 'at'>),
      at: iso(p.at),
    })),
    questions: questions.map((q): QuestionView => ({
      id: q.id,
      body: q.body,
      askedAt: iso(q.askedAt),
      answer: q.answer,
      answeredBy: q.answeredBy,
      answeredAt: q.answeredAt ? iso(q.answeredAt) : null,
    })),
    decisions: decisions.map((d): DecisionView => ({
      id: d.id,
      kind: d.kind,
      sha: d.sha,
      note: d.note,
      at: iso(d.at),
    })),
    coordinatorActions: actions.map((a) => actionView(a, row)),
    runs: runs.map((r): RunView => ({
      skills: r.skills,
      id: r.id,
      role: r.role,
      harness: r.harness,
      model: r.model,
      effort: r.effort,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      attempt: r.attempt,
      costUsd: r.costUsd,
      durationMs: r.durationMs,
      ok: r.ok,
      quota: r.quota,
      conversation: r.conversation,
      eventFrom: r.eventFrom,
      eventTo: r.eventTo,
      at: iso(r.at),
    })),
    messages: messages.map((m): MessageView => ({
      id: m.id,
      author: m.author,
      mode: m.mode,
      text: m.text,
      delivery: m.delivery,
      reason: m.reason,
      answer: m.answer,
      costUsd: m.costUsd,
      at: iso(m.createdAt),
      answeredAt: m.answeredAt ? iso(m.answeredAt) : null,
    })),
    guide: guideAvailability(row),
    terminals: kept.map((k): TerminalView => ({
      role: k.role as TerminalView['role'],
      engine: k.harness,
      available: mayOpen.kind === 'action',
      ...(mayOpen.kind === 'action' ? {} : { reason: mayOpen.reason }),
    })),
    watches: watches.map((w): WatchView => ({
      id: w.id,
      sha: w.sha,
      tag: w.tag,
      status: w.status,
      revertUrl: w.revertUrl,
      detail: w.detail,
      startedAt: iso(w.startedAt),
      endedAt: w.endedAt ? iso(w.endedAt) : null,
      acknowledged: w.acknowledgedAt !== null,
    })),
    deliveries: deliveries.map((d): DeliveryView => ({
      id: d.id,
      kind: d.kind,
      tag: d.tag,
      url: d.url,
      sha: d.sha,
      actor: d.actor,
      at: iso(d.at),
    })),
  }
}

const oneLine = (text: string, max = 200) => text.replace(/\s+/g, ' ').trim().slice(0, max)

/**
 * What waits for a person: a question to answer, a pull request nobody approved yet, work handed
 * over after three attempts, and a run that failed. Oldest first, because that is what has waited
 * the longest.
 */
/**
 * The assistants whose key a provider refuses: each waits for the owner like a stopped agent, with no task (#1137).
 * A refusal for credit stays on the health page only.
 */
export async function inboxAlerts(db: Database): Promise<AssistProviderRefusal[]> {
  return (await readRefusals(db)).filter((r) => r.reason === 'auth')
}

/**
 * The open findings of queues no worker takes, with no run started in any repository (#1253): the owner learns of
 * them in the inbox, since nothing else will move the queued tasks. Other stalled queues stay on the health page.
 */
export async function inboxQueueAlerts(db: Database): Promise<QueueAlert[]> {
  const rows = await db
    .select()
    .from(finding)
    .where(
      and(
        eq(finding.subject, 'queue'),
        isNull(finding.resolvedAt),
        sql`${finding.detail} like ${`%${CHECK_WORKERS}%`}`,
      ),
    )
    .orderBy(asc(finding.firstSeenAt))
  return rows.map((f) => ({
    repository: f.ref ?? '',
    taskId: f.taskId,
    detail: f.detail,
    since: f.firstSeenAt.toISOString(),
  }))
}

/**
 * The checks that failed in the latest verification of each task (#1593), read in one query for every task: the
 * newest row of each check, from which `failedChecksOf` keeps the failing ones on the newest commit.
 */
async function failedChecksByTask(
  db: Database,
  taskIds: number[],
): Promise<Map<number, FailedCheckView[]>> {
  if (taskIds.length === 0) return new Map()
  const rows = await db
    .selectDistinctOn([evidence.taskId, evidence.name], {
      id: evidence.id,
      taskId: evidence.taskId,
      name: evidence.name,
      command: evidence.command,
      sha: evidence.sha,
      passed: evidence.passed,
      exitCode: evidence.exitCode,
      timedOut: evidence.timedOut,
      output: evidence.output,
    })
    .from(evidence)
    .where(inArray(evidence.taskId, taskIds))
    .orderBy(evidence.taskId, evidence.name, desc(evidence.id))
  const byTask = new Map<number, typeof rows>()
  for (const row of rows) byTask.set(row.taskId, [...(byTask.get(row.taskId) ?? []), row])
  const failed = new Map<number, FailedCheckView[]>()
  for (const [taskId, checks] of byTask) {
    const views = failedChecksOf(checks).map((c): FailedCheckView => ({
      name: c.name,
      command: c.command,
      exitCode: c.exitCode,
      timedOut: c.timedOut,
      excerpt: failureExcerpt(c.output),
    }))
    if (views.length > 0) failed.set(taskId, views)
  }
  return failed
}

export async function inbox(db: Database): Promise<InboxItem[]> {
  const rows = await db
    .select()
    .from(task)
    .where(inArray(task.stage, ['waiting', 'done', 'handoff', 'failed']))
  const all = await cards(db, rows)
  const items: InboxItem[] = []
  const escalated = await db
    .select()
    .from(coordinatorAction)
    .where(eq(coordinatorAction.outcome, 'escalated'))
    .orderBy(asc(coordinatorAction.at), asc(coordinatorAction.id))
  // The latest escalation of each task: it is the current one only when it came after the stage event the
  // item is about, because a task a person resumed and that later failed is another incident.
  const latest = new Map(escalated.map((a) => [a.taskId, a]))
  const lastEvents = await lastStageEvents(
    db,
    all.map((c) => c.id),
  )
  const failedChecks = await failedChecksByTask(
    db,
    all.filter((c) => c.stage !== 'done').map((c) => c.id),
  )
  for (const card of all) {
    const failed = failedChecks.get(card.id)
    const checks = failed ? { failedChecks: failed } : {}
    const last = lastEvents.get(card.id)
    const detail = (last?.detail ?? {}) as Record<string, unknown>
    const at = last ? iso(last.at) : card.updatedAt
    const escalation = latest.get(card.id)
    const coordinatorReason =
      escalation && (!last || escalation.at >= last.at) ? escalation.reason : null
    if (card.stage === 'waiting') {
      items.push({
        task: card,
        kind: 'question',
        summary: oneLine(String(detail.question ?? 'A question')),
        coordinatorReason: null,
        at,
        ...checks,
      })
    } else if (card.stage === 'handoff') {
      items.push({
        task: card,
        kind: 'handoff',
        summary: oneLine(String(detail.reason ?? 'Needs a person')),
        coordinatorReason,
        at,
        ...checks,
      })
    } else if (card.stage === 'failed') {
      const quota = detail.quota === true
      const error = oneLine(String(detail.error ?? 'The run failed'))
      items.push({
        task: card,
        kind: 'failed',
        summary: quota ? `Out of quota. ${error}` : error,
        coordinatorReason,
        at,
        ...checks,
      })
    } else if (card.stage === 'done' && !card.approved && !card.resolved && !card.integrated) {
      items.push({
        task: card,
        kind: 'review',
        summary: 'Pull request ready to review',
        coordinatorReason: null,
        at,
      })
    }
  }
  const red = await db
    .select()
    .from(watch)
    .where(and(eq(watch.status, 'red'), isNull(watch.acknowledgedAt)))
  if (red.length > 0) {
    const owners = await cards(
      db,
      await db
        .select()
        .from(task)
        .where(inArray(task.id, [...new Set(red.map((w) => w.taskId))])),
    )
    // A red watch a later release of the same branch passed is over, even before `watch-main` ends it (#1965).
    const green = await db
      .select()
      .from(watch)
      .where(
        and(
          eq(watch.status, 'green'),
          inArray(watch.repository, [...new Set(red.map((w) => w.repository))]),
        ),
      )
    for (const w of red) {
      if (supersededBy(w, green)) continue
      const owner = owners.find((c) => c.id === w.taskId)
      if (!owner) continue
      items.push({
        task: owner,
        kind: 'main_red',
        summary: `The default branch went red after ${w.tag ?? 'a release'}. ${revertSentence(
          w.revertUrl,
          w.revertState,
        )} ${oneLine(w.detail ?? '')}`.trim(),
        coordinatorReason: null,
        at: iso(w.endedAt ?? w.startedAt),
      })
    }
  }
  return items.sort((a, b) => a.at.localeCompare(b.at))
}

/**
 * What the factory costs and what is wrong with it. Cost is told per agent and per role, because a
 * builder and a reviewer on different agents are two different bills, and an agent that reports no
 * cost (Codex) is counted as runs, not as zero dollars.
 */
export async function health(db: Database, now = new Date()): Promise<HealthReport> {
  const since = (ms: number) => new Date(now.getTime() - ms)
  const spent = async (from?: Date) => {
    const [row] = await db
      .select({ total: sql<number>`coalesce(sum(${agentRun.costUsd}), 0)` })
      .from(agentRun)
      .where(from ? gt(agentRun.at, from) : undefined)
    return Number(row.total)
  }
  const groups = await db
    .select({
      harness: agentRun.harness,
      role: agentRun.role,
      runs: sql<number>`count(*)`,
      reportedRuns: sql<number>`count(${agentRun.costUsd})`,
      costUsd: sql<number>`coalesce(sum(${agentRun.costUsd}), 0)`,
      avgDurationMs: sql<number>`coalesce(avg(${agentRun.durationMs}), 0)`,
      failed: sql<number>`count(*) filter (where not ${agentRun.ok} and not ${agentRun.quota})`,
      quota: sql<number>`count(*) filter (where ${agentRun.quota})`,
    })
    .from(agentRun)
    .groupBy(agentRun.harness, agentRun.role)
    .orderBy(agentRun.harness, agentRun.role)
  const [perTask] = await db
    .select({
      tasks: sql<number>`count(*) filter (where ${task.costUsd} > 0)`,
      total: sql<number>`coalesce(sum(${task.costUsd}), 0)`,
    })
    .from(task)
  const tasks = Number(perTask.tasks)
  const open = await db
    .select({ f: finding, title: task.issueTitle })
    .from(finding)
    .leftJoin(task, eq(task.id, finding.taskId))
    .where(isNull(finding.resolvedAt))
    .orderBy(asc(finding.firstSeenAt))
  return {
    cost: {
      last24HoursUsd: await spent(since(24 * 3_600_000)),
      last7DaysUsd: await spent(since(7 * 24 * 3_600_000)),
      totalUsd: await spent(),
      tasks,
      avgPerTaskUsd: tasks === 0 ? 0 : Number(perTask.total) / tasks,
      groups: groups.map((g): CostGroup => ({
        harness: g.harness,
        role: g.role,
        runs: Number(g.runs),
        reportedRuns: Number(g.reportedRuns),
        costUsd: Number(g.costUsd),
        avgDurationMs: Math.round(Number(g.avgDurationMs)),
        failed: Number(g.failed),
        quota: Number(g.quota),
      })),
    },
    findings: open.map(({ f, title }): FindingView => ({
      id: f.id,
      kind: f.kind,
      subject: f.subject,
      taskId: f.taskId,
      taskTitle: title,
      ref: f.ref,
      detail: f.detail,
      firstSeenAt: iso(f.firstSeenAt),
      lastSeenAt: iso(f.lastSeenAt),
    })),
    assistProviders: await readRefusals(db),
    openRouter: assistantProviderItem(await openRouterFacts()),
    servedCommit: buildCommit(),
    selfDeploys: await selfDeploys(db),
  }
}

/** How many decisions of the `self-deploy` cron the health page lists. */
export const SELF_DEPLOYS_SHOWN = 20

/** The newest decisions of the `self-deploy` cron (#1188): the deploys of production, and why one did not run. */
async function selfDeploys(db: Database): Promise<SelfDeployView[]> {
  const rows = await db
    .select()
    .from(selfDeployAttempt)
    .orderBy(desc(selfDeployAttempt.id))
    .limit(SELF_DEPLOYS_SHOWN)
  return rows.map((r) => ({
    id: r.id,
    tag: r.tag,
    mode: r.mode,
    outcome: r.outcome,
    reason: r.reason,
    commitBefore: r.commitBefore,
    commitTarget: r.commitTarget,
    commitAfter: r.commitAfter,
    at: iso(r.createdAt),
    endedAt: r.endedAt ? iso(r.endedAt) : null,
  }))
}
