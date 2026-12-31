import { createHash } from 'node:crypto'
import {
  recoverIssue,
  requestForIssue,
  requestMarker,
  refusedByGithub,
  CLAIM_WAIT_MS,
  CLOCK_SKEW_MS,
} from '../factory/request-marker'
import type { ReadinessJudge } from '../scheduler/judge'
import { parseReadiness, readinessMessage } from '../scheduler/readiness'
import { answerWithin, JUDGE_TIMEOUT_MS } from '../scheduler/schedule'

import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { RouteSubject } from 'loopzero/server/define'

import { automaticAnswerAt } from '../coordinator/exceptions'
import { coordinatorModeFromEnv } from '../coordinator/mode'
import type { Database } from '../db'
import {
  agentRun,
  businessRequest,
  businessReview,
  panelPerson,
  plan,
  question,
  releaseCheckJourney,
  releaseCheckRound,
  repository,
  requestAnswer,
  requestPriority,
  review,
  schedulerDecision,
  stageEvent,
  task,
} from '../db/schema'
import { byFactory } from '../factory/issue-trust'
import { TEST_FILE } from '../factory/test-weakening'
import { takeBoardAnswer, type PollDeps } from '../factory/waiting'
import type { GithubApp } from '../github/app'
import type { Issue, ListedIssue } from '../github/issues'
import type { IssuesApi } from '../github/issues-api'
import type { GithubApi } from '../github/pulls'
import { isFactoryRepository } from '../evals/cases'
import { JOURNEYS } from '../release-check/journeys'
import { priorityOf } from '../scheduler/order'
import {
  businessColumn,
  columnSince,
  DEFAULT_METRIC_PERIOD,
  mayTakeMoreRounds,
  nestFollowUps,
  notReviewedDays,
  PRIORITIES,
  REQUEST_KINDS,
  shipmentOf,
  stalled,
  type BusinessBoardView,
  type BusinessCard,
  type BusinessRoundView,
  type ColumnEvent,
  type MetricPeriod,
  type LiveReview,
  type RequestKind,
} from '../../shared/business-board'
import type { TaskCard } from '../../shared/panel'
import { ActionRefused } from './actions'
import { requestPlans, planCard } from './request-plans'
import { businessMetrics, planMetric, type MetricTask } from './business-metrics'
import { creatorScope, roleOf } from './policy'
import { listCancelled, listTasks } from './queries'
import { enabledRepository, FACTORY_LABEL, readyFactoryLabel, type WorkDeps } from './work'

/** What the business board reads and writes on GitHub, always as the factory's App with a token of the repository. */
export type BusinessDeps = {
  judge?: ReadinessJudge
  planTransaction?: WorkDeps['inTransaction']
  db: Database
  github: Pick<GithubApp, 'installationToken'>
  issues: Pick<IssuesApi, 'createIssue' | 'ensureLabel' | 'addLabels' | 'removeLabel'>
  api: Pick<GithubApi, 'commentOnIssue' | 'listIssueComments'>
  readIssue: (repo: string, issueNumber: number, token: string) => Promise<Issue>
  /** The labels the issue carries now. */
  readLabels: (repo: string, issueNumber: number, token: string) => Promise<string[]>
  /** Every issue of a repository updated since a time, open or closed, with their authors (`listIssuesSince`). */
  listIssuesSince: (repo: string, since: Date, token: string) => Promise<ListedIssue[]>
  /** The GitHub user id of the factory's App: only what it wrote is the factory's. */
  botUserId: number | undefined
  /** One transaction that can queue the resume or the run an answer starts, as `poll-answers` uses. */
  inTransaction: PollDeps['inTransaction']
  /** How long a question may wait, as `poll-answers` is given it: past it, an answer resumes nothing. */
  answerTtlMs: number
  now?: () => Date
}

/** What a submission asks, so a retry of the same submission that asks something else is refused. */
export const requestDigest = (
  input: Pick<NewRequest, 'repository' | 'kind' | 'title' | 'description' | 'large'>,
) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        input.repository.toLowerCase(),
        input.kind,
        input.title.trim(),
        input.description.trim(),
        ...(input.large ? [true] : []),
      ]),
    )
    .digest('hex')

const issueUrl = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`
const keyOf = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`
const nowOf = (deps: Pick<BusinessDeps, 'now'>) => (deps.now ?? (() => new Date()))()

/** Hidden in the body of a request's issue: the submission it was opened for. */
export { requestMarker, refusedByGithub, CLAIM_WAIT_MS }
/** Hidden in the comment that tells the issue the answer typed on the board. */
export const boardAnswerMarker = (questionId: number) =>
  `<!-- loopfactory:board-answer:${questionId} -->`

/**
 * The person a subject is, whatever their role now: a PM who created a request is its creator, and stays it after
 * becoming a requester. Null for the owner, who is no person on the list.
 */
export function personOf(subject: RouteSubject | null | undefined): number | null {
  const role = roleOf(subject)
  if (role !== 'requester' && role !== 'pm' && role !== 'viewer') return null
  return Number((subject as RouteSubject).id.slice('person:'.length))
}

export const actorOf = (subject: RouteSubject | null | undefined) =>
  String((subject as { actor?: string } | null | undefined)?.actor ?? subject?.id)

/**
 * The place of each task's queued work in the line the worker serves, by `available_at` as LoopZero's `dequeue` reads
 * it: the first run of a task in `intake` and the resume of a task whose answer is stored, both of which it takes in
 * that one order. Work that is held, not due or taken has no place.
 */
async function positions(db: Database, taskIds: number[]): Promise<Map<number, number>> {
  if (taskIds.length === 0) return new Map()
  const rows = await db.execute<{ task_id: number; position: number }>(
    sql`select task_id, position from (
          select t.id as task_id,
            row_number() over (order by j.available_at, j.id)::int as position
          from loopzero_jobs j join task t on t.id = (j.input->>'taskId')::int
          where j.failed_at is null
            and ((j.name = 'run-task' and t.stage = 'intake') or (j.name = 'resume-task' and t.stage = 'waiting'))
            and (j.locked_until is null or j.locked_until < now()) and j.available_at <> 'infinity'
        ) line
        where task_id in (${sql.join(
          taskIds.map((id) => sql`${id}`),
          sql`, `,
        )})`,
  )
  return new Map(rows.rows.map((r) => [r.task_id, r.position]))
}

/** The newest observation of each task's priority, from what the scheduler and the board last read of its labels. */
async function observedPriorities(db: Database, taskIds: number[]) {
  const scheduler = taskIds.length
    ? await db
        .selectDistinctOn([schedulerDecision.taskId], {
          taskId: schedulerDecision.taskId,
          detail: schedulerDecision.detail,
          at: schedulerDecision.createdAt,
        })
        .from(schedulerDecision)
        .where(and(inArray(schedulerDecision.taskId, taskIds), eq(schedulerDecision.kind, 'order')))
        .orderBy(schedulerDecision.taskId, desc(schedulerDecision.id))
    : []
  const board = await db.select().from(requestPriority)
  return {
    scheduler: new Map(
      scheduler.map((r) => [
        r.taskId,
        { priority: (r.detail as { priority?: number | null }).priority ?? null, at: r.at },
      ]),
    ),
    board: new Map(board.map((r) => [keyOf(r.repository, r.issueNumber), r])),
  }
}

/**
 * The priority a card shows: the newest of what was read of the issue's labels, by the board after a PM changed it,
 * by the scheduler while it placed the task, or when the issue reached the factory.
 */
function currentPriority(
  card: TaskCard,
  observed: Awaited<ReturnType<typeof observedPriorities>>,
): number | null {
  const seen = [
    { priority: priorityOf(card.labels ?? []), at: new Date(card.createdAt) },
    observed.scheduler.get(card.id),
    observed.board.get(keyOf(card.repository, card.issueNumber)),
  ].filter((o): o is { priority: number | null; at: Date } => o !== undefined)
  return seen.reduce((a, b) => (b.at >= a.at ? b : a)).priority
}

/**
 * How long an accepted request stays on the board after it shipped, unless older ones are asked for (#1237). A request
 * waiting for its acceptance is never folded: it waits for a person (#1858).
 */
export const LIVE_RECENT_MS = 14 * 86_400_000

/**
 * The board as `subject` may see it: every request for the owner and a PM, only their own for a requester. A request
 * whose issue the factory has not taken yet is queued with no task. What shipped is newest first: every request
 * waiting for its acceptance, and the accepted ones that shipped in the last `LIVE_RECENT_MS`, all of them with
 * `olderLive`. A request sent back for changes is shown inside its follow-up (`nestFollowUps`). It reads and asks
 * GitHub nothing.
 */
export async function businessBoard(
  db: Database,
  subject: RouteSubject | null | undefined,
  now = Date.now(),
  period: MetricPeriod = DEFAULT_METRIC_PERIOD,
  { olderLive = false }: { olderLive?: boolean } = {},
): Promise<BusinessBoardView> {
  const role = roleOf(subject)
  const scope = creatorScope(subject)
  if (!role || 'none' in scope) throw new ActionRefused('sign in to the panel')
  const me = personOf(subject)

  // Read tasks before their parent links so a concurrent delivery cannot appear on its own.
  const every = [...(await listTasks(db)), ...(await listCancelled(db))]
  const requests = await db
    .select()
    .from(businessRequest)
    .where('creator' in scope ? eq(businessRequest.personId, scope.creator) : undefined)
    .orderBy(desc(businessRequest.id))
  const byIssue = new Map(
    requests.flatMap((r) =>
      r.issueNumber === null ? [] : [[keyOf(r.repository, r.issueNumber), r] as const],
    ),
  )

  const groups = await requestPlans(db, requests)
  const grouped = new Set<string>()
  for (const { items, r } of groups)
    for (const item of items)
      if (item.issueNumber !== null) {
        const key = keyOf(r.repository, item.issueNumber)
        byIssue.set(key, r)
        grouped.add(key)
      }
  const tasks = every.filter(
    (card) => 'all' in scope || byIssue.has(keyOf(card.repository, card.issueNumber)),
  )
  const ids = tasks.map((card) => card.id)

  const enabled = await db
    .select({ fullName: repository.fullName })
    .from(repository)
    .where(eq(repository.enabled, true))
    .orderBy(asc(repository.fullName))
  const enabledNames = new Set(enabled.map((r) => r.fullName.toLowerCase()))
  // Read the actual source even when a Linear task has no display identifier.
  const sources = ids.length
    ? await db.select({ id: task.id, source: task.source }).from(task).where(inArray(task.id, ids))
    : []
  const githubTasks = new Set(sources.filter((r) => r.source === 'github').map((r) => r.id))
  const reviews = new Map<number, LiveReview>()
  const decisions = ids.length
    ? await db
        .select({
          taskId: businessReview.taskId,
          planId: businessReview.planId,
          actor: sql<string>`coalesce(nullif(${panelPerson.label}, ''), ${businessReview.actor})`,
          at: businessReview.at,
          accepted: isNull(businessReview.note),
          number: businessRequest.issueNumber,
          url: businessRequest.url,
        })
        .from(businessReview)
        .leftJoin(panelPerson, sql`${businessReview.actor} = 'person:' || ${panelPerson.id}`)
        .leftJoin(businessRequest, eq(businessRequest.id, businessReview.requestId))
        .where(inArray(businessReview.taskId, ids))
        .orderBy(asc(businessReview.id))
    : []
  const reviewScopes = new Map(
    tasks.map((t) => [t.id, byIssue.get(keyOf(t.repository, t.issueNumber))?.planId ?? null]),
  )
  for (const r of decisions) {
    if (r.planId !== reviewScopes.get(r.taskId)) continue
    if (r.accepted)
      reviews.set(r.taskId, { kind: 'accepted', actor: r.actor, at: r.at.toISOString() })
    else if (r.number !== null && r.url)
      reviews.set(r.taskId, { kind: 'changes', number: r.number, url: r.url })
  }
  const events = ids.length
    ? await db
        .select({
          taskId: stageEvent.taskId,
          stage: stageEvent.stage,
          at: stageEvent.at,
          detail: stageEvent.detail,
        })
        .from(stageEvent)
        .where(inArray(stageEvent.taskId, ids))
        .orderBy(asc(stageEvent.id))
    : []
  const history = new Map<number, ColumnEvent[]>()
  for (const e of events) {
    const list = history.get(e.taskId) ?? []
    list.push({
      stage: e.stage,
      at: e.at.toISOString(),
      detail: (e.detail as Record<string, unknown> | null) ?? null,
    })
    history.set(e.taskId, list)
  }

  // A task waits on its newest question only (`waiting.ts`): an older one was left behind.
  const waiting = tasks.filter((card) => card.stage === 'waiting').map((card) => card.id)
  const mayAnswer = waiting.length > 0 && coordinatorModeFromEnv(process.env) === 'auto'
  const newest = waiting.length
    ? await db
        .selectDistinctOn([question.taskId], {
          id: question.id,
          taskId: question.taskId,
          body: question.body,
          origin: question.origin,
          askedAt: question.askedAt,
          answer: question.answer,
          answeredAt: question.answeredAt,
        })
        .from(question)
        .where(inArray(question.taskId, waiting))
        .orderBy(question.taskId, desc(question.id))
    : []
  const asked = new Map(newest.map((q) => [q.taskId, q]))
  // Only the owner may waive a deleted test file (#1642), so only the owner is offered the paths.
  const waivable = role === 'owner' ? await waivableTests(db, waiting) : new Map<number, string[]>()

  // Answers typed on the board whose comment on the issue is not confirmed, by task.
  const unposted = ids.length
    ? await db
        .select({ taskId: question.taskId, questionId: requestAnswer.questionId })
        .from(requestAnswer)
        .innerJoin(question, eq(question.id, requestAnswer.questionId))
        .where(and(inArray(question.taskId, ids), isNull(requestAnswer.commentId)))
    : []
  const unpostedOf = new Map(unposted.map((u) => [u.taskId, u.questionId]))

  const observed = await observedPriorities(db, ids)

  const placed = tasks.map((card) => {
    const list = history.get(card.id) ?? []
    const lastReleased = [...list].reverse().find((e) => e.stage === 'released')
    const shipment = shipmentOf(card.stage === 'released' ? lastReleased?.detail : null)
    const q = asked.get(card.id)
    const answered = q?.answer != null
    // Only a request made on the board, or a step of a plan made there, has someone to accept it (#1980).
    const requested = byIssue.has(keyOf(card.repository, card.issueNumber))
    const column = businessColumn(card, {
      shipped: shipment.shipped,
      answered,
      requested,
      review: reviews.get(card.id)?.kind,
    })
    const delivered = column === 'to_accept' || column === 'accepted'
    // When it shipped: the release that shipped it.
    const shippedAt = delivered && lastReleased ? Date.parse(lastReleased.at) : null
    return { card, list, shipment, q, answered, column, delivered, shippedAt, requested }
  })
  // Accepted is about what moves: what shipped in the last two weeks, newest first, the rest only when asked for.
  // Nothing waiting for its acceptance is folded.
  const recent = (s: (typeof placed)[number]) =>
    s.shippedAt === null || now - s.shippedAt <= LIVE_RECENT_MS
  const child = (s: (typeof placed)[number]) =>
    grouped.has(keyOf(s.card.repository, s.card.issueNumber))
  let older = placed.filter((s) => !child(s) && s.column === 'accepted' && !recent(s)).length
  const shaped = [
    ...placed.filter((s) => !s.delivered),
    ...placed
      .filter(
        (s) => s.delivered && (s.column === 'to_accept' || child(s) || olderLive || recent(s)),
      )
      .sort((a, b) => (b.shippedAt ?? 0) - (a.shippedAt ?? 0)),
  ]
  const places = await positions(
    db,
    shaped.filter((s) => s.column === 'queued').map((s) => s.card.id),
  )
  const rounds = await passedRounds(
    db,
    shaped.flatMap(({ card, delivered, shipment }) =>
      delivered ? shipment.versions.map((tag) => ({ repository: card.repository, tag })) : [],
    ),
  )

  const individual: BusinessCard[] = shaped.map(
    ({ card, list, shipment, q, answered, column, delivered, shippedAt, requested }) => {
      const request = byIssue.get(keyOf(card.repository, card.issueNumber))
      const review = reviews.get(card.id)
      // An accepted request is in its column since its acceptance.
      const since =
        request?.planId && shippedAt !== null
          ? new Date(shippedAt).toISOString()
          : columnSince(
              list,
              column,
              card.createdAt,
              answered
                ? q?.answeredAt?.toISOString()
                : column === 'accepted' && review?.kind === 'accepted'
                  ? review.at
                  : undefined,
              request?.createdAt.toISOString(),
            )
      const versions = delivered ? shipment.versions : []
      const round = versions
        .map((tag) => rounds.get(`${card.repository.toLowerCase()}@${tag}`))
        .find((found) => found !== undefined)
      const labels = [...(card.labels ?? []), ...(request ? [request.kind] : [])]
      const unpostedQuestion = unpostedOf.get(card.id)
      return {
        taskId: card.id,
        review,
        canAskForChanges:
          column === 'to_accept' &&
          githubTasks.has(card.id) &&
          enabledNames.has(card.repository.toLowerCase()),
        repository: card.repository,
        issueNumber: card.issueNumber,
        opening: null,
        claim: null,
        url: card.displayIdentifier ? '' : issueUrl(card.repository, card.issueNumber),
        title: card.title,
        column,
        since,
        stalled: stalled(column, since, now),
        notReviewedDays: notReviewedDays(column, since, now),
        queuePosition: column === 'queued' ? (places.get(card.id) ?? null) : null,
        question:
          column === 'needs_answer' && q && !answered
            ? {
                id: q.id,
                text: q.body,
                ...(mayAnswer && q.origin === 'agent'
                  ? { automaticAnswerAt: automaticAnswerAt(q.askedAt).toISOString() }
                  : {}),
                ...(waivable.get(card.id)?.length ? { waivable: waivable.get(card.id) } : {}),
              }
            : null,
        unpostedAnswer:
          unpostedQuestion === undefined ? null : { taskId: card.id, questionId: unpostedQuestion },
        versions,
        ...(column === 'accepted' && !requested && !review ? { unrequested: true as const } : {}),
        inProduction: delivered && isFactoryRepository(card.repository),
        releaseCheck: round ?? null,
        mayTakeMoreRounds: mayTakeMoreRounds(labels),
        priority: currentPriority(card, observed),
        mine: me !== null && request?.personId === me,
      }
    },
  )

  const cards = individual.filter((c) => !grouped.has(keyOf(c.repository, c.issueNumber!)))
  const byKey = new Map(individual.map((c) => [keyOf(c.repository, c.issueNumber!), c]))
  const withCost = role === 'owner' || role === 'pm'
  const measured = await metricTasks(db, tasks, history, reviews, withCost)
  const metricById = new Map(tasks.map((t, i) => [t.id, measured[i]]))
  const measures = measured.filter(
    (_, i) => !grouped.has(keyOf(tasks[i].repository, tasks[i].issueNumber)),
  )
  for (const group of groups) {
    const children = group.items.map((i) =>
      i.issueNumber === null ? undefined : byKey.get(keyOf(group.r.repository, i.issueNumber)),
    )
    const card = planCard(group, children, subject, now)
    measures.push(
      planMetric(
        group.r.createdAt.toISOString(),
        children.flatMap((c) => (c?.taskId ? [metricById.get(c.taskId)!] : [])),
        card,
        withCost ? group.p.costUsd : undefined,
      ),
    )
    const old = card.column === 'accepted' && now - Date.parse(card.since) > LIVE_RECENT_MS
    if (old) older++
    if (!old || olderLive) cards.push(card)
  }
  // A request the factory has not taken yet (its issue is being opened, or its delivery is on its way) is queued.
  const taken = new Set(tasks.map((card) => keyOf(card.repository, card.issueNumber)))
  for (const r of requests) {
    if (r.planId !== null) continue
    if (r.issueNumber !== null && taken.has(keyOf(r.repository, r.issueNumber))) continue
    const since = r.createdAt.toISOString()
    const mine = r.personId === me
    cards.push({
      taskId: null,
      repository: r.repository,
      issueNumber: r.issueNumber,
      opening:
        r.issueNumber !== null
          ? null
          : now - r.claimedAt.getTime() < CLAIM_WAIT_MS
            ? 'opening'
            : 'unconfirmed',
      // Only its creator settles an unconfirmed submission.
      claim: r.issueNumber === null && mine ? r.submissionId : null,
      url: r.url ?? '',
      title: r.title,
      column: 'queued',
      since,
      stalled: false,
      queuePosition: null,
      question: null,
      unpostedAnswer: null,
      versions: [],
      releaseCheck: null,
      mayTakeMoreRounds: mayTakeMoreRounds([r.kind]),
      priority: null,
      mine: me !== null && mine,
    })
  }

  // Every request on the board is measured: a task by its history, from its first intake, and a request whose issue
  // the factory has not taken yet, shown above as queued, as open from its submission. Once its task exists it is that
  // task, never both.
  const waitingForDelivery: MetricTask[] = requests
    .filter(
      (r) =>
        r.planId === null &&
        (r.issueNumber === null || !taken.has(keyOf(r.repository, r.issueNumber))),
    )
    .map((r) => ({ createdAt: r.createdAt.toISOString(), events: [], questions: [], costs: [] }))
  const metrics = businessMetrics([...measures, ...waitingForDelivery], {
    now,
    periodDays: period,
    withCost,
  })
  return {
    role,
    cards: nestFollowUps(cards),
    repositories: enabled.map((r) => r.fullName),
    olderLive: older,
    metrics,
  }
}

/**
 * What the measures read of the tasks the viewer sees (#1195): the history already read, every question, and, only
 * for a viewer who may see cost, the cost each agent pass reported.
 */
async function metricTasks(
  db: Database,
  tasks: readonly TaskCard[],
  history: ReadonlyMap<number, ColumnEvent[]>,
  reviews: ReadonlyMap<number, LiveReview>,
  withCost: boolean,
): Promise<MetricTask[]> {
  const ids = tasks.map((card) => card.id)
  const asked = ids.length
    ? await db
        .select({
          taskId: question.taskId,
          askedAt: question.askedAt,
          answeredAt: question.answeredAt,
          answeredBy: question.answeredBy,
        })
        .from(question)
        .where(inArray(question.taskId, ids))
    : []
  const runs =
    withCost && ids.length
      ? await db
          .select({ taskId: agentRun.taskId, costUsd: agentRun.costUsd })
          .from(agentRun)
          .where(inArray(agentRun.taskId, ids))
      : []
  const questions = new Map<number, MetricTask['questions'][number][]>()
  for (const q of asked) {
    const list = questions.get(q.taskId) ?? []
    list.push({
      askedAt: q.askedAt.toISOString(),
      answeredAt: q.answeredAt?.toISOString() ?? null,
      answeredBy: q.answeredBy,
    })
    questions.set(q.taskId, list)
  }
  const costs = new Map<number, (number | null)[]>()
  for (const r of runs) {
    if (r.taskId === null) continue
    costs.set(r.taskId, [...(costs.get(r.taskId) ?? []), r.costUsd])
  }
  return tasks.map((card) => ({
    createdAt: card.createdAt,
    review: reviews.get(card.id)?.kind,
    events: history.get(card.id) ?? [],
    questions: questions.get(card.id) ?? [],
    ...(withCost ? { costs: costs.get(card.id) ?? [] } : {}),
  }))
}

/** The passed Release check rounds of the shipped versions, by `<repository>@<tag>`, the repository lower-cased. */
async function passedRounds(db: Database, shipped: { repository: string; tag: string }[]) {
  const found = new Map<string, { roundId: number; tag: string; passedAt: string }>()
  const tags = [...new Set(shipped.map((s) => s.tag))]
  if (tags.length === 0) return found
  const rows = await db
    .select()
    .from(releaseCheckRound)
    .where(and(inArray(releaseCheckRound.tag, tags), eq(releaseCheckRound.state, 'passed')))
  for (const r of rows) {
    found.set(`${r.repository.toLowerCase()}@${r.tag}`, {
      roundId: r.id,
      tag: r.tag,
      passedAt: (r.endedAt ?? r.startedAt).toISOString(),
    })
  }
  return found
}

/** A passed round's journeys for a PM: what the user did and saw. Screenshots stay on the owner's page. */
export async function businessRound(
  db: Database,
  roundId: number,
): Promise<BusinessRoundView | undefined> {
  const [round] = await db.select().from(releaseCheckRound).where(eq(releaseCheckRound.id, roundId))
  if (!round || round.state !== 'passed') return undefined
  const journeys = await db
    .select()
    .from(releaseCheckJourney)
    .where(eq(releaseCheckJourney.roundId, round.id))
    .orderBy(asc(releaseCheckJourney.id))
  return {
    id: round.id,
    tag: round.tag,
    repository: round.repository,
    passedAt: (round.endedAt ?? round.startedAt).toISOString(),
    journeys: journeys.map((j) => {
      const known = JOURNEYS.find((journey) => journey.key === j.journey)
      return {
        title: known?.title ?? j.journey,
        state: j.state,
        steps: [...(known?.steps ?? [])],
        oracle: j.oracle,
        observed: j.observed,
      }
    }),
  }
}

export type NewRequest = {
  /** The form's own id, the same on every retry of one submission. */
  submissionId: string
  repository: string
  kind: RequestKind
  title: string
  description: string
  large?: boolean
}

/** Why a request cannot be created, or nothing when it can. */
export function requestProblem(input: NewRequest): string | undefined {
  if (!REQUEST_KINDS.includes(input.kind)) return `unknown kind ${String(input.kind)}`
  const title = input.title.trim()
  if (title === '' || title.length > 200) return 'the title must be 1 to 200 characters'
  if (input.description.trim() === '') return 'say what is wanted in the description'
  if (input.description.length > 10_000) return 'the description is longer than 10,000 characters'
  return undefined
}

const KIND_LABELS: Record<RequestKind, string> = {
  bug: 'bug',
  feature: 'feature',
  performance: 'performance',
  documentation: 'documentation',
  configuration: 'configuration',
}

type RequestRow = typeof businessRequest.$inferSelect
type Created = { repository: string; number: number; url: string }

const createdOf = (r: RequestRow): Created => ({
  repository: r.repository,
  number: r.issueNumber!,
  url: r.url ?? issueUrl(r.repository, r.issueNumber!),
})

/** What GitHub says of a claim whose answer was lost: its issue, none, or something the factory cannot tell apart. */
type Reconciled = { found: Created } | { none: true } | { unsure: string }

/**
 * Looks on GitHub for the issue a claim may have opened when its answer was lost: an issue of the repository, open or
 * closed, whatever its labels and title now, that the factory's App itself opened (its author's id, never a login)
 * with the submission's marker in its body. Records it and returns it. That no issue was opened is concluded only when
 * it is ruled out: with no App user id to tell its own issues apart, or any issue the App opened while the claim was
 * out that no request records (its title and marker may both have been edited away), the claim stays (`unsure`).
 */
async function reconcile(deps: BusinessDeps, r: RequestRow): Promise<Reconciled> {
  if (deps.botUserId === undefined)
    return {
      unsure:
        'the factory cannot tell the issues its App opened (GITHUB_APP_BOT_USER_ID is not set), so it cannot tell whether GitHub opened this request: ask the owner',
    }
  const { token } = await deps.github.installationToken(r.repository)
  const result = await recoverIssue(
    deps.db,
    deps,
    r.repository,
    token,
    r.submissionId,
    r.claimedAt,
    r.createdAt,
  )
  if (!('found' in result)) return result
  const marked = result.found
  const url = issueUrl(r.repository, marked.number)
  await deps.db
    .update(businessRequest)
    .set({ issueNumber: marked.number, url })
    .where(and(eq(businessRequest.id, r.id), isNull(businessRequest.issueNumber)))
  return { found: { repository: r.repository, number: marked.number, url } }
}

/** The claim of a submission, when the subject made it. */
async function ownClaim(deps: BusinessDeps, subject: RouteSubject | null | undefined, id: string) {
  const [r] = await deps.db
    .select()
    .from(businessRequest)
    .where(eq(businessRequest.submissionId, id))
  if (!r || r.personId !== personOf(subject))
    throw new ActionRefused('this submission is not yours')
  return r
}

/**
 * Settles a submission whose issue is unknown, for the board's "check again": GitHub's issue when the App opened one
 * for it, else, once the claim waited `CLAIM_WAIT_MS` (no call to GitHub can still open it), the claim is given back
 * and the request is to be created again.
 */
export async function settleRequest(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  submissionId: string,
): Promise<{ created: Created } | { released: true }> {
  const r = await ownClaim(deps, subject, submissionId)
  if (r.planId !== null) throw new ActionRefused('This request has a plan')
  if (r.issueNumber !== null) return { created: createdOf(r) }
  const expiredBeforeRead = nowOf(deps).getTime() - r.claimedAt.getTime() >= CLAIM_WAIT_MS
  const seen = await reconcile(deps, r)
  if ('found' in seen) return { created: seen.found }
  if ('unsure' in seen) throw new ActionRefused(seen.unsure)
  if (!expiredBeforeRead)
    throw new ActionRefused('this request is still being opened: check again in a few minutes')
  const [released] = await deps.db
    .delete(businessRequest)
    .where(
      and(
        eq(businessRequest.id, r.id),
        isNull(businessRequest.issueNumber),
        eq(businessRequest.claimedAt, r.claimedAt),
      ),
    )
    .returning({ id: businessRequest.id })
  if (!released) {
    const current = await ownClaim(deps, subject, submissionId)
    if (current.issueNumber !== null) return { created: createdOf(current) }
    throw new ActionRefused('this request is still being opened: check again in a few minutes')
  }
  return { released: true }
}

/**
 * Opens the issue of a request as the factory's App, labelled `factory` and with its kind, in an enabled repository,
 * and records who asked. The submission is claimed before GitHub is asked, so a retry or a second click never opens a
 * second issue:
 * - an issue already recorded for it is answered again;
 * - one whose answer was lost is looked for on GitHub (`reconcile`), and the claim is taken again only once it
 *   waited `CLAIM_WAIT_MS` and GitHub has none;
 * - a refusal of GitHub (`refusedByGithub`) gives the claim back; any other failure keeps it, since the issue may exist.
 */
export async function createRequest(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  input: NewRequest,
): Promise<Created | { planId: number }> {
  const role = roleOf(subject)
  if (!role || role === 'viewer') throw new ActionRefused('sign in to the panel')
  const problem = requestProblem(input)
  if (problem) throw new ActionRefused(problem)
  const me = personOf(subject)
  const row = await enabledRepository(deps, input.repository)
  const title = input.title.trim()
  const digest = requestDigest({ ...input, repository: row.fullName })
  const at = nowOf(deps)
  const values = {
    submissionId: input.submissionId,
    repository: row.fullName,
    personId: me,
    kind: input.kind,
    title,
    digest,
    claimedAt: at,
  }
  const [prior] = await deps.db
    .select()
    .from(businessRequest)
    .where(eq(businessRequest.submissionId, input.submissionId))
  let large = input.large
  if (!prior && !large && deps.judge) {
    const answer = await answerWithin(
      deps.judge,
      readinessMessage({
        repository: row.fullName,
        issueNumber: 0,
        title,
        body: input.description,
      }),
      JUDGE_TIMEOUT_MS,
    )
    if ('response' in answer) large = parseReadiness(answer.response).reason === 'several_changes'
  }
  if (!prior && large) {
    if (!deps.planTransaction) throw new ActionRefused('Planning is unavailable')
    const planId = await deps.planTransaction(async (tx, enqueue) => {
      const [request] = await tx
        .insert(businessRequest)
        .values(values)
        .onConflictDoNothing()
        .returning()
      if (!request) return
      const [draft] = await tx
        .insert(plan)
        .values({ repository: row.fullName, goal: title + '\n\n' + input.description.trim() })
        .returning()
      await tx
        .update(businessRequest)
        .set({ planId: draft.id })
        .where(eq(businessRequest.id, request.id))
      await enqueue(draft.id)
      return draft.id
    })
    if (planId) return { planId }
  }
  let [claim] =
    prior || large
      ? []
      : await deps.db.insert(businessRequest).values(values).onConflictDoNothing().returning()
  if (!claim) {
    const existing = await ownClaim(deps, subject, input.submissionId)
    // A submission is one request: a retry that asks something else (another repository, kind, title or text) would
    // record an issue it did not open, so it is refused.
    if (existing.digest !== digest)
      throw new ActionRefused(
        'this form was already sent with other words or another repository: send it as a new request',
      )
    if (existing.planId !== null) return { planId: existing.planId }
    if (existing.issueNumber !== null) return createdOf(existing)
    const seen = await reconcile(deps, existing)
    if ('found' in seen) return seen.found
    if ('unsure' in seen) throw new ActionRefused(seen.unsure)
    if (at.getTime() - existing.claimedAt.getTime() < CLAIM_WAIT_MS)
      throw new ActionRefused(
        'this request is already being opened: it shows on the board once GitHub opened it',
      )
    ;[claim] = await deps.db
      .update(businessRequest)
      .set({ claimedAt: at })
      .where(
        and(
          eq(businessRequest.id, existing.id),
          isNull(businessRequest.issueNumber),
          eq(businessRequest.claimedAt, existing.claimedAt),
        ),
      )
      .returning()
    if (!claim) throw new ActionRefused('this request is already being opened')
  }
  const giveBack = () =>
    deps.db
      .delete(businessRequest)
      .where(
        and(
          eq(businessRequest.id, claim.id),
          isNull(businessRequest.issueNumber),
          eq(businessRequest.claimedAt, at),
        ),
      )
  let token: string
  try {
    token = (await deps.github.installationToken(row.fullName)).token
    await readyFactoryLabel(deps, row.fullName, token)
  } catch (error) {
    // Nothing was asked of GitHub's issues yet.
    await giveBack()
    throw error
  }
  let created: { number: number; url: string }
  try {
    created = await deps.issues.createIssue(row.fullName, token, {
      title,
      body: `${input.description.trim()}\n\n---\n_Requested from the loopfactory business board._\n${requestMarker(input.submissionId)}`,
      labels: [FACTORY_LABEL, KIND_LABELS[input.kind]],
    })
  } catch (error) {
    if (refusedByGithub(error)) await giveBack()
    throw error
  }
  await deps.db
    .update(businessRequest)
    .set({ issueNumber: created.number, url: created.url })
    .where(eq(businessRequest.id, claim.id))
  return { repository: row.fullName, ...created }
}

/** The task, when the subject may act on it: a requester only on a request they created. */
export async function taskFor(
  db: Database,
  subject: RouteSubject | null | undefined,
  taskId: number,
) {
  const [row] = await db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new ActionRefused('there is no such request')
  const scope = creatorScope(subject)
  if ('all' in scope) return row
  if ('creator' in scope) {
    const [own] = await db
      .select({ id: businessRequest.id })
      .from(businessRequest)
      .where(
        and(
          requestForIssue(row.repository, row.issueNumber),
          eq(businessRequest.personId, scope.creator),
        ),
      )
    if (own) return row
  }
  throw new ActionRefused('there is no such request')
}

const chatOwner = { id: 'owner', actor: 'owner:chat' }

type IssueTarget = { repository: string; issueNumber: number }

async function chatTarget(deps: BusinessDeps, target: IssueTarget) {
  const { fullName } = await enabledRepository(deps, target.repository)
  const [row] = await deps.db
    .select({ id: task.id, stage: task.stage })
    .from(task)
    .where(
      and(
        sql`lower(${task.repository}) = lower(${fullName})`,
        eq(task.issueNumber, target.issueNumber),
        eq(task.source, 'github'),
      ),
    )
  return { fullName, row }
}

/** GitHub is authoritative even when the factory has never taken the issue. */
export async function readChatIssue(deps: BusinessDeps, target: IssueTarget) {
  const { fullName, row } = await chatTarget(deps, target)
  const { token } = await deps.github.installationToken(fullName)
  const issue = await deps.readIssue(fullName, target.issueNumber, token)
  const comments = await deps.api.listIssueComments(
    fullName,
    token,
    target.issueNumber,
    new Date(0),
  )
  const [latest] = row
    ? await deps.db
        .select({
          id: question.id,
          body: question.body,
          answer: question.answer,
          actor: requestAnswer.actor,
          commentId: requestAnswer.commentId,
        })
        .from(question)
        .leftJoin(requestAnswer, eq(requestAnswer.questionId, question.id))
        .where(eq(question.taskId, row.id))
        .orderBy(desc(question.id))
        .limit(1)
    : []
  return {
    repository: fullName,
    issue,
    comments: comments.map(({ author, body, createdAt }) => ({ author, body, createdAt })),
    task: row ?? null,
    question:
      row?.stage === 'waiting' && latest?.answer === null
        ? { id: latest.id, body: latest.body }
        : null,
    unconfirmedAnswer:
      latest?.actor === chatOwner.actor && latest.commentId === null
        ? { questionId: latest.id, answer: latest.answer }
        : null,
  }
}

/**
 * The deleted test files the newest review of each task holds as a major guard finding: the paths the owner may
 * waive with an answer (#1642).
 */
async function waivableTests(db: Database, taskIds: number[]): Promise<Map<number, string[]>> {
  if (taskIds.length === 0) return new Map()
  const rows = await db
    .selectDistinctOn([review.taskId], { taskId: review.taskId, findings: review.findings })
    .from(review)
    .where(inArray(review.taskId, taskIds))
    .orderBy(review.taskId, desc(review.id))
  return new Map(
    rows.map((r) => [
      r.taskId,
      [
        ...new Set(
          (Array.isArray(r.findings) ? (r.findings as unknown[]) : []).flatMap((f) => {
            const found = f as { severity?: unknown; file?: unknown; issue?: unknown } | null
            return found?.severity === 'major' &&
              found.issue === 'a test file was deleted' &&
              typeof found.file === 'string'
              ? [found.file]
              : []
          }),
        ),
      ],
    ]),
  )
}

/** The most deleted test files one answer may waive. */
const WAIVES_MAX = 20

/**
 * The deleted test files an answer waives (#1642), checked: only the owner, answering on the board and not through
 * the chat agent, may waive, and only paths that are test files. Nothing to waive gives nothing.
 */
export function boardWaivers(
  paths: string[] | undefined,
  by: { owner: boolean; fromChat: boolean },
): string[] | undefined {
  if (!paths || paths.length === 0) return undefined
  if (!by.owner || by.fromChat)
    throw new ActionRefused('only the owner, on the board, waives a deleted test file')
  const kept = [...new Set(paths)]
  if (kept.length > WAIVES_MAX)
    throw new ActionRefused(`an answer waives at most ${WAIVES_MAX} test files`)
  for (const path of kept) {
    if (!path || path.length > 500 || !TEST_FILE.test(path))
      throw new ActionRefused(`${JSON.stringify(path.slice(0, 100))} is not a test file`)
  }
  return kept
}

/**
 * Whether a board answer is the owner's correction of the task (#1649): the owner, on the board, says the answer changes
 * scope or acceptance, or waives a deleted test file the plan kept. Stored as `requestChanges`, it is the owner request
 * the resumed run gives the builder, every review and every rework, through later questions too, as a "request
 * changes" on the waiting question is. Any other answer stays an answer for the builder, and the reviewer never sees it.
 * Only the question a builder asked is corrected so: a readiness answer goes into the first run's issue.
 */
export function ownerCorrection(
  q: Pick<typeof question.$inferSelect, 'origin'>,
  by: { owner: boolean; fromChat: boolean; changesAcceptance?: boolean; waives?: string[] },
): boolean {
  if (!by.changesAcceptance && !by.waives) return false
  if (by.changesAcceptance && (!by.owner || by.fromChat))
    throw new ActionRefused('only the owner, on the board, changes acceptance with an answer')
  return q.origin === 'agent'
}

/** Only the owner-only chat agents expose this action, behind their approval. */
export async function answerChatQuestion(
  deps: BusinessDeps,
  input: IssueTarget & { questionId: number; answer: string },
) {
  const { row } = await chatTarget(deps, input)
  if (!row) throw new ActionRefused('no GitHub task for this issue')
  return answerRequest(deps, chatOwner, row.id, input.questionId, input.answer)
}

/**
 * Tells the issue the answer typed on the board, once. One pass at a time posts it: a pass takes the answer's
 * `posting_at`, and another finds it taken for `CLAIM_WAIT_MS` (no call to GitHub lasts that long). A pass after one
 * whose answer was lost first looks for the comment that pass may have left (the App's, by its author's id, never a
 * login, with the question's marker). It posts nothing when the factory cannot tell its App's comments apart, or
 * when a comment the App left since, that is no question or answer it recorded, may be that one without its marker. A
 * refusal of GitHub (`refusedByGithub`) gives the turn back at once.
 */
async function postAnswer(
  deps: BusinessDeps,
  row: typeof task.$inferSelect,
  q: typeof question.$inferSelect,
  text: string,
): Promise<string> {
  const [rec] = await deps.db.select().from(requestAnswer).where(eq(requestAnswer.questionId, q.id))
  if (!rec) throw new ActionRefused('this question was not answered from the board')
  // Another pass recorded the comment since this one read the answer: the same refusal as when it is read recorded.
  if (rec.commentId !== null) throw new ActionRefused('this question was already answered')
  const at = nowOf(deps)
  const busy = () =>
    new ActionRefused('this answer is being posted on the issue: check again in a few minutes')
  if (rec.postingAt !== null && at.getTime() - rec.postingAt.getTime() < CLAIM_WAIT_MS) throw busy()
  // An earlier pass asked GitHub for the comment and its answer was lost: the comment may be there.
  const mayBePosted = rec.postingAt !== null
  if (mayBePosted && deps.botUserId === undefined)
    throw new ActionRefused(
      'the factory cannot tell the comments its App left (GITHUB_APP_BOT_USER_ID is not set), so it cannot tell whether this answer reached the issue: ask the owner',
    )
  // Asked before the turn is taken: a token GitHub did not give posts nothing, and leaves nothing to look for.
  const { token } = await deps.github.installationToken(row.repository)
  const [turn] = await deps.db
    .update(requestAnswer)
    // The first pass's time stays: a later turn never moves where a comment it may have made is looked for.
    .set({ postingAt: at, firstPostingAt: sql`coalesce(${requestAnswer.firstPostingAt}, ${at})` })
    .where(
      and(
        eq(requestAnswer.id, rec.id),
        isNull(requestAnswer.commentId),
        rec.postingAt === null
          ? isNull(requestAnswer.postingAt)
          : eq(requestAnswer.postingAt, rec.postingAt),
      ),
    )
    .returning()
  if (!turn) throw busy()
  const record = async (commentId: string) => {
    await deps.db.update(requestAnswer).set({ commentId }).where(eq(requestAnswer.id, rec.id))
    return commentId
  }
  /** Gives the turn back as it was found: a failure before the comment was asked for changes nothing. */
  const giveBack = (postingAt: Date | null) =>
    deps.db
      .update(requestAnswer)
      .set({ postingAt })
      .where(and(eq(requestAnswer.id, rec.id), eq(requestAnswer.postingAt, at)))
  if (mayBePosted) {
    // Every pass that may have made the comment started after the first one; GitHub's clock may disagree.
    const from = new Date((rec.firstPostingAt ?? rec.postingAt!).getTime() - CLOCK_SKEW_MS)
    let found: { id: string } | { maybe: string } | undefined
    try {
      const comments = await deps.api.listIssueComments(
        row.repository,
        token,
        row.issueNumber,
        from,
      )
      const ours = comments.filter((c) => byFactory(c.authorId, deps.botUserId))
      const marked = ours.find((c) => c.body.includes(boardAnswerMarker(q.id)))
      if (marked) found = { id: marked.id }
      else {
        // Its marker may have been edited away: any comment the App left since that pass, that is no question the
        // factory asked and no other answer it recorded, may be this one.
        const known = new Set([
          ...(
            await deps.db
              .select({ id: question.commentId })
              .from(question)
              .where(eq(question.taskId, row.id))
          ).map((r) => r.id),
          ...(
            await deps.db
              .select({ id: requestAnswer.commentId })
              .from(requestAnswer)
              .innerJoin(question, eq(question.id, requestAnswer.questionId))
              .where(eq(question.taskId, row.id))
          ).map((r) => r.id),
        ])
        const maybe = ours.find((c) => c.createdAt.getTime() >= from.getTime() && !known.has(c.id))
        if (maybe) found = { maybe: maybe.id }
      }
    } catch (error) {
      await giveBack(rec.postingAt)
      throw error
    }
    if (found && 'id' in found) return record(found.id)
    if (found) {
      await giveBack(rec.postingAt)
      throw new ActionRefused(
        `the issue has a comment of the App (${found.maybe}) that may be this answer without its mark, so it is not posted again: ask the owner`,
      )
    }
  }
  try {
    return await record(
      await deps.api.commentOnIssue(
        row.repository,
        token,
        row.issueNumber,
        [
          boardAnswerMarker(q.id),
          rec.actor === chatOwner.actor
            ? '**Owner answer from panel chat:**'
            : '**Answer from the business board:**',
          '',
          text,
        ].join('\n'),
      ),
    )
  } catch (error) {
    // Refused, nothing was made, and no earlier comment exists (none was asked for, or none was found).
    if (refusedByGithub(error)) await giveBack(null)
    throw error
  }
}

/**
 * Answers the question a request waits on. The answer is stored through `takeBoardAnswer`, the transaction
 * `poll-answers` takes an answer written on GitHub with, which queues the resume of the builder or the first run after
 * a readiness question: the task leaves "Needs your answer" the same way, at once. The issue is then told in a comment
 * of the App. When that comment is not confirmed, the answer still counts, the card says so, and sending it again
 * posts the comment unless GitHub has it.
 */
export async function answerRequest(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  taskId: number,
  questionId: number,
  text: string,
  approvedIssue?: { repository: string; issueNumber: number },
  waive?: string[],
  changesAcceptance?: boolean,
): Promise<{ taskId: number; questionId: number; commentId: string | null }> {
  const row = await taskFor(deps.db, subject, taskId)
  if (row.source !== 'github') throw new ActionRefused('only a GitHub issue takes an answer here')
  if (
    approvedIssue &&
    (row.repository.toLowerCase() !== approvedIssue.repository.toLowerCase() ||
      row.issueNumber !== approvedIssue.issueNumber)
  )
    throw new ActionRefused('this task does not match the approved issue')
  const [q] = await deps.db.select().from(question).where(eq(question.id, questionId))
  if (!q || q.taskId !== taskId)
    throw new ActionRefused('this question is not waiting for an answer')
  const [recorded] = await deps.db
    .select()
    .from(requestAnswer)
    .where(eq(requestAnswer.questionId, questionId))
  const actor = actorOf(subject)
  const fromChat = actor === chatOwner.actor
  if (recorded) {
    // An explicit issue reply approves a new answer only.
    if (approvedIssue || recorded.commentId !== null || q.answer === null)
      throw new ActionRefused('this question was already answered')
    if (fromChat && (recorded.actor !== actor || q.answer !== text))
      throw new ActionRefused('only the original chat answer can be posted again')
    // The answer counts already: only the comment is missing.
    return { taskId, questionId, commentId: await postAnswer(deps, row, q, q.answer) }
  }
  const reply = fromChat ? text : text.trim()
  if (!reply.trim()) throw new ActionRefused('an answer says something')
  if (reply.length > 4_000) throw new ActionRefused('the answer is longer than 4,000 characters')
  const owner = roleOf(subject) === 'owner'
  const waives = boardWaivers(waive, { owner, fromChat })
  const correction = ownerCorrection(q, { owner, fromChat, changesAcceptance, waives })
  const taken = await takeBoardAnswer(
    deps.inTransaction,
    q,
    {
      text: reply,
      by: fromChat ? 'owner, in panel chat' : `${actor}, on the business board`,
      verifiedOwner: owner,
      ...(waives ? { waives } : {}),
      ...(correction ? { requestChanges: true as const } : {}),
    },
    nowOf(deps),
    deps.answerTtlMs,
    async (tx) => {
      await tx.insert(requestAnswer).values({ questionId, actor })
    },
  )
  if (!taken) throw new ActionRefused('this question is not waiting for an answer')
  try {
    return { taskId, questionId, commentId: await postAnswer(deps, row, q, reply) }
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'board_answer_not_posted',
        taskId,
        questionId,
        error: String(error),
      }),
    )
    return { taskId, questionId, commentId: null }
  }
}

/**
 * Gives a request the `priority:N` label in place of every other label the scheduler reads as a priority
 * (`priorityOf`, whatever its case or spacing), read from the issue as it is now; other labels stay, and a label that
 * already says N stays as it is. The labels are read again afterwards, also when a step failed, and the priority they
 * give is recorded: that is what the card shows, and what is answered.
 */
export async function setPriority(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  taskId: number,
  priority: number,
): Promise<{ taskId: number; priority: number | null }> {
  const role = roleOf(subject)
  if (role !== 'owner' && role !== 'pm') throw new ActionRefused('only a PM may change a priority')
  if (!(PRIORITIES as readonly number[]).includes(priority))
    throw new ActionRefused(`a priority is one of ${PRIORITIES.join(', ')}`)
  const row = await taskFor(deps.db, subject, taskId)
  if (row.source !== 'github') throw new ActionRefused('only a GitHub issue has labels here')
  const { token } = await deps.github.installationToken(row.repository)
  const labels = await deps.readLabels(row.repository, row.issueNumber, token)
  let failure: unknown
  try {
    if (!labels.some((label) => priorityOf([label]) === priority))
      await deps.issues.addLabels(row.repository, token, row.issueNumber, [`priority:${priority}`])
    for (const label of labels) {
      const said = priorityOf([label])
      if (said !== null && said !== priority)
        await deps.issues.removeLabel(row.repository, token, row.issueNumber, label)
    }
  } catch (error) {
    failure = error
  }
  const effective = priorityOf(await deps.readLabels(row.repository, row.issueNumber, token))
  const key = { repository: row.repository.toLowerCase(), issueNumber: row.issueNumber }
  const actor = actorOf(subject)
  await deps.db
    .insert(requestPriority)
    .values({ ...key, priority: effective, actor, at: nowOf(deps) })
    .onConflictDoUpdate({
      target: [requestPriority.repository, requestPriority.issueNumber],
      set: { priority: effective, actor, at: nowOf(deps) },
    })
  if (failure !== undefined) throw failure
  return { taskId, priority: effective }
}
