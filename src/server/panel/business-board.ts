import { createHash } from 'node:crypto'

import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { RouteSubject } from 'loopzero/server/define'

import type { Database } from '../db'
import {
  businessRequest,
  panelPerson,
  question,
  releaseCheckJourney,
  releaseCheckRound,
  repository,
  requestAnswer,
  requestPriority,
  requestReview,
  schedulerDecision,
  stageEvent,
  task,
} from '../db/schema'
import { byFactory } from '../factory/issue-trust'
import { plain } from '../factory/public-text'
import { takeBoardAnswer, type PollDeps } from '../factory/waiting'
import type { GithubApp } from '../github/app'
import type { ListedIssue } from '../github/issues'
import type { IssuesApi } from '../github/issues-api'
import type { GithubApi } from '../github/pulls'
import { RateLimited } from '../github/rate-limit'
import { JOURNEYS } from '../release-check/journeys'
import { priorityOf } from '../scheduler/order'
import {
  businessColumn,
  columnSince,
  mayTakeMoreRounds,
  PRIORITIES,
  REQUEST_KINDS,
  reviewState,
  shipmentOf,
  stalled,
  type BusinessBoardView,
  type BusinessCard,
  type BusinessRoundView,
  type ColumnEvent,
  type RequestKind,
} from '../../shared/business-board'
import type { TaskCard } from '../../shared/panel'
import { ActionRefused } from './actions'
import { creatorScope, roleOf } from './policy'
import { listCancelled, listTasks } from './queries'
import { enabledRepository, FACTORY_LABEL, readyFactoryLabel } from './work'

/** What the business board reads and writes on GitHub, always as the factory's App with a token of the repository. */
export type BusinessDeps = {
  db: Database
  github: Pick<GithubApp, 'installationToken'>
  issues: Pick<IssuesApi, 'createIssue' | 'ensureLabel' | 'addLabels' | 'removeLabel'>
  api: Pick<GithubApi, 'commentOnIssue' | 'listIssueComments'>
  /** The labels the issue carries now. */
  readLabels: (repo: string, issueNumber: number, token: string) => Promise<string[]>
  /** Every issue of a repository updated since a time, open or closed, with their authors (`listIssuesSince`). */
  listIssuesSince: (repo: string, since: Date, token: string) => Promise<ListedIssue[]>
  /** Whether an issue is open now; undefined when GitHub did not say, which is never taken as closed. */
  readIssueState: (
    repo: string,
    issueNumber: number,
    token: string,
  ) => Promise<'open' | 'closed' | undefined>
  /** The GitHub user id of the factory's App: only what it wrote is the factory's. */
  botUserId: number | undefined
  /** One transaction that can queue the resume or the run an answer starts, as `poll-answers` uses. */
  inTransaction: PollDeps['inTransaction']
  /** How long a question may wait, as `poll-answers` is given it: past it, an answer resumes nothing. */
  answerTtlMs: number
  now?: () => Date
}

/**
 * How long a claimed submission may wait for GitHub's answer before it counts as unconfirmed: longer than any call to
 * GitHub lasts, so a claim is never taken again while its call may still open the issue.
 */
export const CLAIM_WAIT_MS = 10 * 60_000
/** How far the clocks of the factory and GitHub may disagree, when an issue's opening is compared with a claim. */
const CLOCK_SKEW_MS = 5 * 60_000

/** What a submission asks, so a retry of the same submission that asks something else is refused. */
export const requestDigest = (
  input: Pick<NewRequest, 'repository' | 'kind' | 'title' | 'description'>,
) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        input.repository.toLowerCase(),
        input.kind,
        input.title.trim(),
        input.description.trim(),
      ]),
    )
    .digest('hex')

const issueUrl = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`
const keyOf = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`
const nowOf = (deps: Pick<BusinessDeps, 'now'>) => (deps.now ?? (() => new Date()))()

/** Hidden in the body of a request's issue: the submission it was opened for. */
export const requestMarker = (submissionId: string) => `<!-- aifactory:request:${submissionId} -->`
/** Hidden in the comment that tells the issue the answer typed on the board. */
export const boardAnswerMarker = (questionId: number) =>
  `<!-- aifactory:board-answer:${questionId} -->`

/**
 * Whether GitHub refused a write, so nothing was made: it answered 4xx, or the call was refused for the rate limit.
 * Anything else (a 5xx, a dropped connection, an answer that could not be read) may have made it.
 */
export function refusedByGithub(error: unknown): boolean {
  if (error instanceof RateLimited) return true
  return error instanceof Error && /^GitHub answered 4\d\d\b/.test(error.message)
}

/**
 * The person a subject is, whatever their role now: a PM who created a request is its creator, and stays it after
 * becoming a requester. Null for the owner, who is no person on the list.
 */
export function personOf(subject: RouteSubject | null | undefined): number | null {
  const role = roleOf(subject)
  if (role !== 'requester' && role !== 'pm') return null
  return Number((subject as RouteSubject).id.slice('person:'.length))
}

const actorOf = (subject: RouteSubject | null | undefined) =>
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
 * The board as `subject` may see it: every request for the owner and a PM, only their own for a requester. A request
 * whose issue the factory has not taken yet is queued with no task. It reads and asks GitHub nothing.
 */
export async function businessBoard(
  db: Database,
  subject: RouteSubject | null | undefined,
  now = Date.now(),
): Promise<BusinessBoardView> {
  const role = roleOf(subject)
  const scope = creatorScope(subject)
  if (!role || 'none' in scope) throw new ActionRefused('sign in to the panel')
  const me = personOf(subject)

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

  const every = [...(await listTasks(db)), ...(await listCancelled(db))]
  const tasks = every.filter(
    (card) => 'all' in scope || byIssue.has(keyOf(card.repository, card.issueNumber)),
  )
  const ids = tasks.map((card) => card.id)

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
  const newest = waiting.length
    ? await db
        .selectDistinctOn([question.taskId], {
          id: question.id,
          taskId: question.taskId,
          body: question.body,
          answer: question.answer,
          answeredAt: question.answeredAt,
        })
        .from(question)
        .where(inArray(question.taskId, waiting))
        .orderBy(question.taskId, desc(question.id))
    : []
  const asked = new Map(newest.map((q) => [q.taskId, q]))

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

  const shaped = tasks.map((card) => {
    const list = history.get(card.id) ?? []
    const lastReleased = [...list].reverse().find((e) => e.stage === 'released')
    const shipment = shipmentOf(card.stage === 'released' ? lastReleased?.detail : null)
    const q = asked.get(card.id)
    const answered = q?.answer != null
    const column = businessColumn(card, { shipped: shipment.shipped, answered })
    return { card, list, shipment, q, answered, column }
  })
  const places = await positions(
    db,
    shaped.filter((s) => s.column === 'queued').map((s) => s.card.id),
  )
  const rounds = await passedRounds(
    db,
    shaped.flatMap(({ card, column, shipment }) =>
      column === 'live'
        ? shipment.versions.map((tag) => ({ repository: card.repository, tag }))
        : [],
    ),
  )

  const reviewed = await reviewsOf(db, ids)
  // Ask for changes files a GitHub issue in a repository the factory still takes issues from (`askForChanges`), so
  // only a live card of such a task offers it.
  const live = shaped.filter((s) => s.column === 'live').map((s) => s.card.id)
  const askable = new Set(
    live.length
      ? (
          await db
            .select({ id: task.id })
            .from(task)
            .innerJoin(repository, sql`lower(${repository.fullName}) = lower(${task.repository})`)
            .where(
              and(inArray(task.id, live), eq(task.source, 'github'), eq(repository.enabled, true)),
            )
        ).map((r) => r.id)
      : [],
  )

  const cards: BusinessCard[] = shaped.map(({ card, list, shipment, q, answered, column }) => {
    const request = byIssue.get(keyOf(card.repository, card.issueNumber))
    const since = columnSince(
      list,
      column,
      card.createdAt,
      answered ? q?.answeredAt?.toISOString() : undefined,
      request?.createdAt.toISOString(),
    )
    const versions = column === 'live' ? shipment.versions : []
    const round = versions
      .map((tag) => rounds.get(`${card.repository.toLowerCase()}@${tag}`))
      .find((found) => found !== undefined)
    const labels = [...(card.labels ?? []), ...(request ? [request.kind] : [])]
    const unpostedQuestion = unpostedOf.get(card.id)
    return {
      taskId: card.id,
      repository: card.repository,
      issueNumber: card.issueNumber,
      opening: null,
      claim: null,
      url: card.displayIdentifier ? '' : issueUrl(card.repository, card.issueNumber),
      title: card.title,
      column,
      since,
      stalled: stalled(column, since, now),
      queuePosition: column === 'queued' ? (places.get(card.id) ?? null) : null,
      question: column === 'needs_answer' && q && !answered ? { id: q.id, text: q.body } : null,
      unpostedAnswer: unpostedQuestion === undefined ? null : { questionId: unpostedQuestion },
      versions,
      releaseCheck: round ?? null,
      mayTakeMoreRounds: mayTakeMoreRounds(labels),
      review: column === 'live' ? reviewState(since, reviewed.first.get(card.id), now) : null,
      acceptance: reviewed.accepted.get(card.id) ?? null,
      followUps: reviewed.followUps.get(card.id) ?? [],
      mayAskForChanges: askable.has(card.id),
      priority: currentPriority(card, observed),
      mine: me !== null && request?.personId === me,
    }
  })

  // A request the factory has not taken yet (its issue is being opened, or its delivery is on its way) is queued.
  const taken = new Set(tasks.map((card) => keyOf(card.repository, card.issueNumber)))
  for (const r of requests) {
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
      // Only its creator settles an unconfirmed submission of the form; a follow-up's is settled by asking for
      // changes again on the original card, which looks for its issue on GitHub the same way.
      claim: r.issueNumber === null && mine && r.followUpOf === null ? r.submissionId : null,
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
      review: null,
      acceptance: null,
      followUps: [],
      mayAskForChanges: false,
      priority: null,
      mine: me !== null && mine,
    })
  }

  const enabled = await db
    .select({ fullName: repository.fullName })
    .from(repository)
    .where(eq(repository.enabled, true))
    .orderBy(asc(repository.fullName))
  return { role, cards, repositories: enabled.map((r) => r.fullName) }
}

/**
 * What the requesters made of the tasks (#1194): the first review of each (what `reviewState` reads), its acceptance
 * with the name of who accepted (null for the owner), and its follow-ups, oldest first.
 */
async function reviewsOf(db: Database, ids: number[]) {
  const first = new Map<number, { outcome: 'accepted' | 'changes_requested' }>()
  const accepted = new Map<number, { by: string | null; at: string }>()
  const followUps = new Map<number, { issueNumber: number | null; url: string }[]>()
  if (ids.length === 0) return { first, accepted, followUps }
  const rows = await db
    .select()
    .from(requestReview)
    .where(inArray(requestReview.taskId, ids))
    .orderBy(asc(requestReview.id))
  const people = rows
    .map((r) => /^person:(\d+)$/.exec(r.actor)?.[1])
    .filter((id): id is string => id !== undefined)
    .map(Number)
  const labels = new Map(
    (people.length
      ? await db
          .select({ id: panelPerson.id, label: panelPerson.label })
          .from(panelPerson)
          .where(inArray(panelPerson.id, people))
      : []
    ).map((p) => [`person:${p.id}`, p.label]),
  )
  for (const r of rows) {
    if (!first.has(r.taskId)) first.set(r.taskId, { outcome: r.outcome })
    if (r.outcome === 'accepted')
      accepted.set(r.taskId, {
        by: r.actor.startsWith('owner') ? null : (labels.get(r.actor) ?? r.actor),
        at: r.at.toISOString(),
      })
  }
  const asked = await db
    .select()
    .from(businessRequest)
    .where(inArray(businessRequest.followUpOf, ids))
    .orderBy(asc(businessRequest.id))
  for (const r of asked)
    followUps.set(r.followUpOf!, [
      ...(followUps.get(r.followUpOf!) ?? []),
      {
        issueNumber: r.issueNumber,
        url: r.url ?? (r.issueNumber === null ? '' : issueUrl(r.repository, r.issueNumber)),
      },
    ])
  return { first, accepted, followUps }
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
}

/** Why a request cannot be created, or nothing when it can. */
export function requestProblem(input: NewRequest): string | undefined {
  // Only the factory names a submission any other way (a follow-up's), and the form may never claim one of those.
  if (!UUID.test(input.submissionId)) return 'a submission is named by a UUID'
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

/**
 * What GitHub says of a claim whose answer was lost: its issue, none, something the factory cannot tell apart, or that
 * a call is asking GitHub for it now (`busy`), whose answer settles it.
 */
type Reconciled = { found: Created } | { none: true } | { unsure: string } | { busy: true }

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
  const from = new Date(r.createdAt.getTime() - CLOCK_SKEW_MS)
  const ours = (await deps.listIssuesSince(r.repository, from, token)).filter(
    (issue) => byFactory(issue.authorId, deps.botUserId) && issue.createdAt >= from,
  )
  const known = await recordedIssues(deps.db, r.repository)
  // Only the factory's own mark counts: the last line of a body the App wrote. A person's text sits above it (a
  // request's description, a follow-up's note), so a mark quoted there, or another submission's, is never taken.
  const marked = ours.filter((issue) => markedFor(issue.body, r.submissionId))
  if (marked.length > 1)
    return {
      unsure: `GitHub has ${marked.map((i) => `#${i.number}`).join(' and ')} with the mark of this request: ask the owner`,
    }
  if (marked.length === 1) {
    const [issue] = marked
    // Another request already records it: taking it here would join two requests to one issue.
    const holder = known.get(issue.number)
    if (holder !== undefined && holder !== r.id)
      return {
        unsure: `GitHub's #${issue.number} has the mark of this request but another request records it: ask the owner`,
      }
    const url = issueUrl(r.repository, issue.number)
    // Recorded only while no call is asking GitHub for it: that call records its own answer.
    const recorded = await deps.db.transaction(async (raw) => {
      const tx = raw as unknown as Database
      if (!(await lockClaim(tx, r.id))) return false
      await tx
        .update(businessRequest)
        .set({ issueNumber: issue.number, url, openedAt: nowOf(deps) })
        .where(eq(businessRequest.id, r.id))
      return true
    })
    if (recorded) return { found: { repository: r.repository, number: issue.number, url } }
    const [again] = await deps.db.select().from(businessRequest).where(eq(businessRequest.id, r.id))
    if (!again) return { none: true }
    if (again.issueNumber === issue.number) return { found: createdOf(again) }
    if (again.issueNumber === null) return { busy: true }
    return {
      unsure: `GitHub's #${issue.number} has the mark of this request but it records another issue: ask the owner`,
    }
  }
  const until = r.claimedAt.getTime() + CLAIM_WAIT_MS + CLOCK_SKEW_MS
  // Its title and body may both have been edited since: any issue the App opened while the claim was out that no
  // request records may be this one.
  const maybe = ours.find((issue) => issue.createdAt.getTime() <= until && !known.has(issue.number))
  if (maybe)
    return {
      unsure: `GitHub has #${maybe.number}, which may be this request without its mark: ask the owner`,
    }
  return { none: true }
}

/** The issue numbers the requests of a repository record, each with the request that records it. */
async function recordedIssues(db: Database, repo: string) {
  const rows = await db
    .select({ id: businessRequest.id, n: businessRequest.issueNumber })
    .from(businessRequest)
    .where(sql`lower(${businessRequest.repository}) = lower(${repo})`)
  return new Map(rows.filter((row) => row.n !== null).map((row) => [row.n!, row.id]))
}

/** Whether a body ends with a submission's mark on a line of its own, as the factory writes it (`requestMarker`). */
function markedFor(body: string, submissionId: string): boolean {
  const last = body.trimEnd().split(/\r?\n/).at(-1)
  return last?.trim() === requestMarker(submissionId)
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
  if (r.issueNumber !== null) return { created: createdOf(r) }
  const seen = await reconcile(deps, r)
  if ('found' in seen) return { created: seen.found }
  if ('unsure' in seen) throw new ActionRefused(seen.unsure)
  const busy = 'this request is still being opened: check again in a few minutes'
  if ('busy' in seen || nowOf(deps).getTime() - r.claimedAt.getTime() < CLAIM_WAIT_MS)
    throw new ActionRefused(busy)
  // Given back only while no call is asking GitHub for it, and while it is still the claim read.
  const released = await deps.db.transaction(async (raw) => {
    const tx = raw as unknown as Database
    if (!(await lockClaim(tx, r.id, r.claimedAt))) return false
    await tx.delete(businessRequest).where(eq(businessRequest.id, r.id))
    return true
  })
  if (!released) throw new ActionRefused(busy)
  return { released: true }
}

/**
 * Opens the issue of a request as the factory's App, labelled `factory` and with its kind, in an enabled repository,
 * and records who asked. The submission is claimed before GitHub is asked, so a retry or a second click never opens a
 * second issue:
 * - an issue already recorded for it is answered again;
 * - one whose answer was lost is looked for on GitHub (`reconcile`), and the claim is taken again only once it
 *   waited `CLAIM_WAIT_MS`, no call is asking GitHub for it (`askingGithub`) and GitHub has none;
 * - a refusal of GitHub (`refusedByGithub`) gives the claim back; any other failure keeps it, since the issue may exist.
 */
export async function createRequest(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  input: NewRequest,
): Promise<Created> {
  const role = roleOf(subject)
  if (!role) throw new ActionRefused('sign in to the panel')
  const problem = requestProblem(input)
  if (problem) throw new ActionRefused(problem)
  const me = personOf(subject)
  const row = await enabledRepository(deps, input.repository)
  const title = input.title.trim()
  const opened = await openRequest(
    deps,
    {
      submissionId: input.submissionId,
      repository: row.fullName,
      personId: me,
      kind: input.kind,
      title,
      digest: requestDigest({ ...input, repository: row.fullName }),
    },
    {
      title,
      body: `${input.description.trim()}\n\n---\n_Requested from the aifactory business board._\n${requestMarker(input.submissionId)}`,
      labels: [FACTORY_LABEL, KIND_LABELS[input.kind]],
    },
    {
      retry: (existing) => {
        if (existing.personId !== me) throw new ActionRefused('this submission is not yours')
        // A submission is one request: a retry that asks something else (another repository, kind, title or text) would
        // record an issue it did not open, so it is refused.
        if (existing.digest !== requestDigest({ ...input, repository: row.fullName }))
          throw new ActionRefused(
            'this form was already sent with other words or another repository: send it as a new request',
          )
      },
    },
  )
  return opened.created
}

/** How often a caller that waits for another's claim reads it again. */
const CLAIM_POLL_MS = 250

type OpenOptions = {
  /** Refuses a claim of the same submission that may not be taken again (another person's, or one that asks something else). */
  retry: (existing: RequestRow) => void
  /**
   * Written in the same transaction as a claim, new or taken again, and deleted with it when the claim is given back. A
   * claim taken again asks GitHub with this call's words, so it writes over what the earlier claim wrote.
   */
  onClaim?: (tx: Database, claimId: number) => Promise<void>
  /** How long a caller that finds the claim being opened by another waits for its issue before it is refused. */
  waitMs?: number
}

/**
 * The claim-then-open steps of `createRequest`, for a new request and a follow-up alike. `fresh` is true only when this
 * call made the issue; an issue another call made, or one found again on GitHub, is not.
 */
async function openRequest(
  deps: BusinessDeps,
  values: Pick<
    typeof businessRequest.$inferInsert,
    'submissionId' | 'repository' | 'personId' | 'kind' | 'title' | 'digest' | 'followUpOf'
  >,
  issue: { title: string; body: string; labels: string[] },
  options: OpenOptions,
): Promise<{ created: Created; fresh: boolean }> {
  const at = nowOf(deps)
  const claimNew = async (db: Database) => {
    const [made] = await db
      .insert(businessRequest)
      .values({ ...values, claimedAt: at })
      .onConflictDoNothing()
      .returning()
    if (made && options.onClaim) await options.onClaim(db, made.id)
    return made
  }
  let claim: RequestRow | undefined = options.onClaim
    ? await deps.db.transaction((tx) => claimNew(tx as unknown as Database))
    : await claimNew(deps.db)
  const read = async () =>
    (
      await deps.db
        .select()
        .from(businessRequest)
        .where(eq(businessRequest.submissionId, values.submissionId))
    )[0]
  const deadline = Date.now() + (options.waitMs ?? 0)
  // A claim another call holds or took back: its issue is this call's answer. A caller that waits (`waitMs`) and loses
  // the race to take an expired claim goes round again and waits for the winner's issue.
  while (!claim) {
    let existing = await read()
    if (!existing) throw new ActionRefused('this submission is not yours')
    options.retry(existing)
    // Another call is opening it, or opened it and lost GitHub's answer.
    if (existing.issueNumber === null && options.waitMs) {
      const early = await reconcile(deps, existing)
      if ('found' in early) return { created: early.found, fresh: false }
    }
    // It waits while the claim is young or another call is asking GitHub for it now, which only that call's end settles.
    while (
      existing.issueNumber === null &&
      (at.getTime() - existing.claimedAt.getTime() < CLAIM_WAIT_MS ||
        (await askingGithub(deps.db, existing.id))) &&
      Date.now() < deadline
    ) {
      await new Promise((done) => setTimeout(done, CLAIM_POLL_MS))
      const again = await read()
      if (!again)
        throw new ActionRefused('GitHub refused to open it: send it again to try once more')
      existing = again
    }
    if (existing.issueNumber !== null) return { created: createdOf(existing), fresh: false }
    const seen = await reconcile(deps, existing)
    if ('found' in seen) return { created: seen.found, fresh: false }
    if ('unsure' in seen) throw new ActionRefused(seen.unsure)
    if (
      'busy' in seen ||
      at.getTime() - existing.claimedAt.getTime() < CLAIM_WAIT_MS ||
      (await askingGithub(deps.db, existing.id))
    )
      throw new ActionRefused(
        'this request is already being opened: it shows on the board once GitHub opened it',
      )
    const stale = existing
    // Taken again only when no call is asking GitHub for it: the lock is free and the claim is still the one read.
    claim = await deps.db.transaction(async (raw) => {
      const tx = raw as unknown as Database
      if (!(await lockClaim(tx, stale.id, stale.claimedAt))) return undefined
      const [taken] = await tx
        .update(businessRequest)
        .set({ claimedAt: at })
        .where(eq(businessRequest.id, stale.id))
        .returning()
      if (options.onClaim) await options.onClaim(tx, taken.id)
      return taken
    })
    if (!claim) {
      if (!options.waitMs || Date.now() >= deadline)
        throw new ActionRefused('this request is already being opened')
      await new Promise((done) => setTimeout(done, CLAIM_POLL_MS))
    }
  }
  const claimId = claim.id
  // Deleting the claim deletes what `onClaim` wrote with it (`on delete cascade`).
  const giveBack = () =>
    deps.db
      .delete(businessRequest)
      .where(
        and(
          eq(businessRequest.id, claimId),
          isNull(businessRequest.issueNumber),
          eq(businessRequest.claimedAt, at),
        ),
      )
  let token: string
  try {
    token = (await deps.github.installationToken(values.repository)).token
    await readyFactoryLabel(deps, values.repository, token)
  } catch (error) {
    // Nothing was asked of GitHub's issues yet.
    await giveBack()
    throw error
  }
  // GitHub is asked while this call holds the claim's lock, and its answer is recorded before the lock goes: while it
  // is held nobody takes the claim again, records an issue for it or gives it back (`askingGithub`), so no second issue
  // is asked for while this one's outcome is open. A process that dies lets the lock go with its connection.
  const outcome = await deps.db.transaction(async (raw) => {
    const tx = raw as unknown as Database
    // Taken again by another call while the token was on its way: that call opens the issue.
    if (!(await lockClaim(tx, claimId, at, true))) return { lost: true } as const
    let created: { number: number; url: string }
    try {
      created = await deps.issues.createIssue(values.repository, token, issue)
    } catch (error) {
      if (refusedByGithub(error))
        await tx.delete(businessRequest).where(eq(businessRequest.id, claimId))
      return { error } as const
    }
    await tx
      .update(businessRequest)
      .set({ issueNumber: created.number, url: created.url, openedAt: nowOf(deps) })
      .where(eq(businessRequest.id, claimId))
    return { created } as const
  })
  // Its issue is this call's answer, as for any claim another holds.
  if ('lost' in outcome) return openRequest(deps, values, issue, options)
  if ('error' in outcome) throw outcome.error
  return { created: { repository: values.repository, ...outcome.created }, fresh: true }
}

/**
 * Locks a claim that has no issue yet, and is still the one taken at `claimedAt` when given, for the transaction
 * `tx`; nothing when another transaction holds it (`skip locked`), since that one is asking GitHub for its issue.
 * The call that holds the claim waits for the lock instead (`wait`): a probe holds it only for a moment, and a call
 * asking GitHub holds it only after taking the claim again, which the claim's time then says.
 */
async function lockClaim(tx: Database, id: number, claimedAt?: Date, wait = false) {
  const [row] = await tx
    .select()
    .from(businessRequest)
    .where(
      and(
        eq(businessRequest.id, id),
        isNull(businessRequest.issueNumber),
        claimedAt ? eq(businessRequest.claimedAt, claimedAt) : undefined,
      ),
    )
    .for('update', wait ? {} : { skipLocked: true })
  return row
}

/** Whether a call is asking GitHub for the issue of a claim now: it holds the claim's lock until it has the answer. */
async function askingGithub(db: Database, id: number): Promise<boolean> {
  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database
    const [row] = await tx
      .select({ id: businessRequest.id, issueNumber: businessRequest.issueNumber })
      .from(businessRequest)
      .where(eq(businessRequest.id, id))
    if (!row || row.issueNumber !== null) return false
    return !(await lockClaim(tx, id))
  })
}

/** The task, when the subject may act on it: a requester only on a request they created. */
async function taskFor(db: Database, subject: RouteSubject | null | undefined, taskId: number) {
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
          sql`lower(${businessRequest.repository}) = lower(${row.repository})`,
          eq(businessRequest.issueNumber, row.issueNumber),
          eq(businessRequest.personId, scope.creator),
        ),
      )
    if (own) return row
  }
  throw new ActionRefused('there is no such request')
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
  if (rec.commentId !== null) return rec.commentId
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
        [boardAnswerMarker(q.id), '**Answer from the business board:**', '', text].join('\n'),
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
): Promise<{ taskId: number; questionId: number; commentId: string | null }> {
  const row = await taskFor(deps.db, subject, taskId)
  if (row.source !== 'github') throw new ActionRefused('only a GitHub issue takes an answer here')
  const [q] = await deps.db.select().from(question).where(eq(question.id, questionId))
  if (!q || q.taskId !== taskId)
    throw new ActionRefused('this question is not waiting for an answer')
  const [recorded] = await deps.db
    .select()
    .from(requestAnswer)
    .where(eq(requestAnswer.questionId, questionId))
  if (recorded) {
    if (recorded.commentId !== null || q.answer === null)
      throw new ActionRefused('this question was already answered from the board')
    // The answer counts already: only the comment is missing.
    return { taskId, questionId, commentId: await postAnswer(deps, row, q, q.answer) }
  }
  const reply = text.trim()
  if (reply === '') throw new ActionRefused('an answer says something')
  if (reply.length > 4_000) throw new ActionRefused('the answer is longer than 4,000 characters')
  const actor = actorOf(subject)
  const taken = await takeBoardAnswer(
    deps.inTransaction,
    q,
    { text: reply, by: `${actor}, on the business board` },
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

/**
 * The versions a task is live in: those of its last `released` event, when that shipped (`shipmentOf`), the same reading
 * that puts its card in "Live". Anything else is refused: only a live request is accepted or sent back.
 */
async function liveVersions(db: Database, row: typeof task.$inferSelect): Promise<string[]> {
  const [last] =
    row.stage === 'released'
      ? await db
          .select({ detail: stageEvent.detail })
          .from(stageEvent)
          .where(and(eq(stageEvent.taskId, row.id), eq(stageEvent.stage, 'released')))
          .orderBy(desc(stageEvent.id))
          .limit(1)
      : []
  const shipment = shipmentOf(last?.detail as Record<string, unknown> | null | undefined)
  if (!shipment.shipped) throw new ActionRefused('only a live request is reviewed')
  return shipment.versions
}

/**
 * Accepts a live request (#1194): its requester on their own, a PM and the owner on any. Recorded once per task, with
 * who and when; accepting it again answers the acceptance already recorded.
 */
export async function acceptRequest(
  deps: Pick<BusinessDeps, 'db' | 'now'>,
  subject: RouteSubject | null | undefined,
  taskId: number,
): Promise<{ taskId: number; actor: string; at: string }> {
  if (!roleOf(subject)) throw new ActionRefused('sign in to the panel')
  const row = await taskFor(deps.db, subject, taskId)
  const versions = await liveVersions(deps.db, row)
  await deps.db
    .insert(requestReview)
    .values({ taskId, outcome: 'accepted', actor: actorOf(subject), versions, at: nowOf(deps) })
    .onConflictDoNothing()
  const [accepted] = await deps.db
    .select()
    .from(requestReview)
    .where(and(eq(requestReview.taskId, taskId), eq(requestReview.outcome, 'accepted')))
  return { taskId, actor: accepted.actor, at: accepted.at.toISOString() }
}

/** The longest note a request for changes takes: `plain()` keeps no more. */
export const CHANGES_NOTE_MAX = 2_000

/**
 * The submission of a task's `n`th follow-up: the same for every person and every retry, so two asks claim one. It is
 * never a UUID, the only shape a submission of the form may have (`requestProblem`), so nobody can claim it first.
 */
export const followUpSubmission = (taskId: number, n: number) => `follow-up-${taskId}-${n}`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Asks for changes to a live request (#1194): its requester on their own, a PM and the owner on any. It files a
 * follow-up request in the same repository, labelled `factory`, naming the original issue and the versions it shipped
 * in, with the note as its body through `plain()`, and the original's requester as its requester; it then starts in
 * "Queued" like any request. While any follow-up of it is open, or one is being opened, that one is the answer instead
 * of a second; a new one is filed only once GitHub says every one is closed, and only in a repository still enabled. A
 * state GitHub does not give is never taken as closed. Each follow-up is recorded once as a `changes_requested` review
 * of the task, in the same transaction as its claim.
 */
export async function askForChanges(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  taskId: number,
  note: string,
): Promise<{ taskId: number; followUp: Created; existing: boolean }> {
  if (!roleOf(subject)) throw new ActionRefused('sign in to the panel')
  const text = note.trim()
  if (text === '') throw new ActionRefused('say what is missing')
  if (text.length > CHANGES_NOTE_MAX)
    throw new ActionRefused(
      `the note is longer than ${CHANGES_NOTE_MAX.toLocaleString('en')} characters`,
    )
  const row = await taskFor(deps.db, subject, taskId)
  if (row.source !== 'github') throw new ActionRefused('only a GitHub issue takes a follow-up here')
  const versions = await liveVersions(deps.db, row)
  const followUps = await deps.db
    .select()
    .from(businessRequest)
    .where(eq(businessRequest.followUpOf, taskId))
    .orderBy(asc(businessRequest.id))
  // Any follow-up GitHub opened that is still open is the answer, the newest first: an older one may have been opened
  // again. This holds also while a newer claim waits for its issue, since that claim may be taken again and open one.
  const opened = followUps.filter((f) => f.issueNumber !== null).reverse()
  if (opened.length > 0) {
    const { token } = await deps.github.installationToken(row.repository)
    for (const f of opened) {
      const state = await deps.readIssueState(f.repository, f.issueNumber!, token)
      if (state === undefined)
        throw new ActionRefused(
          `GitHub did not say whether the follow-up #${f.issueNumber} is still open: try again later`,
        )
      if (state === 'open') return { taskId, followUp: createdOf(f), existing: true }
    }
  }
  // Only the newest can be still waiting for its issue: no follow-up is claimed while one is. Its claim is taken again.
  const n = followUps.at(-1)?.issueNumber === null ? followUps.length - 1 : followUps.length
  // A new follow-up goes only to a repository the factory still takes issues from.
  const repo = await enabledRepository(deps, row.repository)
  const [original] = await deps.db
    .select()
    .from(businessRequest)
    .where(
      and(
        sql`lower(${businessRequest.repository}) = lower(${row.repository})`,
        eq(businessRequest.issueNumber, row.issueNumber),
      ),
    )
  const kind = (REQUEST_KINDS as readonly string[]).includes(original?.kind ?? '')
    ? (original!.kind as RequestKind)
    : 'feature'
  const submissionId = followUpSubmission(taskId, n)
  const digest = createHash('sha256').update(submissionId).digest('hex')
  // The original title may be an outside author's: the App posts it as inert text, like the note.
  const title = `Changes to #${row.issueNumber}: ${plain(row.issueTitle)}`.slice(0, 200)
  const released = versions.join(', ')
  const filed = await openRequest(
    deps,
    {
      submissionId,
      repository: repo.fullName,
      personId: original?.personId ?? null,
      kind,
      title,
      digest,
      followUpOf: taskId,
    },
    {
      title,
      body: [
        `Follow-up of #${row.issueNumber}, released in ${released}: what is still missing, in the words of who asked.`,
        '',
        plain(text),
        '',
        '---',
        '_Changes asked for from the aifactory business board._',
        requestMarker(submissionId),
      ].join('\n'),
      labels: [FACTORY_LABEL, KIND_LABELS[kind]],
    },
    {
      retry: (existing) => {
        if (existing.followUpOf !== taskId || existing.digest !== digest)
          throw new ActionRefused('this follow-up is not of this request')
      },
      // The action is recorded with its claim: who asked, when and on which versions, once, whatever GitHub answers.
      // A claim taken again sends this ask's note and versions, so its review becomes this ask's, in the same
      // transaction: the review recorded is always that of the words GitHub was last asked to open.
      onClaim: async (tx, claimId) => {
        const review = { actor: actorOf(subject), versions, at: nowOf(deps) }
        await tx
          .insert(requestReview)
          .values({ taskId, outcome: 'changes_requested', followUpRequestId: claimId, ...review })
          .onConflictDoUpdate({ target: requestReview.followUpRequestId, set: review })
      },
      // A second ask while the first is opening the follow-up answers with it.
      waitMs: FOLLOW_UP_WAIT_MS,
    },
  )
  if (!filed.fresh) {
    // An issue another call opened, or one GitHub opened for a claim whose answer was lost, is the answer only while it
    // is open: one that closed since is a follow-up like the others, and this ask files the next.
    const { token } = await deps.github.installationToken(filed.created.repository)
    const state = await deps.readIssueState(filed.created.repository, filed.created.number, token)
    if (state === undefined)
      throw new ActionRefused(
        `GitHub did not say whether the follow-up #${filed.created.number} is still open: try again later`,
      )
    if (state === 'closed') return askForChanges(deps, subject, taskId, note)
  }
  return { taskId, followUp: filed.created, existing: !filed.fresh }
}

/** How long an ask waits for a follow-up another ask is opening. */
const FOLLOW_UP_WAIT_MS = 30_000
