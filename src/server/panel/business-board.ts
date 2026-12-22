import { randomUUID } from 'node:crypto'

import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { RouteSubject } from 'loopzero/server/define'

import type { Database } from '../db'
import {
  businessRequest,
  ingress,
  question,
  releaseCheckJourney,
  releaseCheckRound,
  repository,
  requestAnswer,
  requestPriority,
  stageEvent,
  task,
} from '../db/schema'
import { answerMarker, boardAnswerMarker } from '../factory/waiting'
import type { GithubApp } from '../github/app'
import type { IssuesApi } from '../github/issues-api'
import type { GithubApi } from '../github/pulls'
import { JOURNEYS } from '../release-check/journeys'
import { priorityOf } from '../scheduler/order'
import {
  businessColumn,
  columnSince,
  mayTakeMoreRounds,
  PRIORITIES,
  REQUEST_KINDS,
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

/** What the business board writes to GitHub, always as the factory's App with a token of the repository. */
export type BusinessDeps = {
  db: Database
  github: Pick<GithubApp, 'installationToken'>
  issues: Pick<IssuesApi, 'createIssue' | 'ensureLabel' | 'addLabels' | 'removeLabel'>
  api: Pick<GithubApi, 'commentOnIssue'>
  /** The labels the issue carries now, read from GitHub. */
  readLabels: (repo: string, issueNumber: number, token: string) => Promise<string[]>
  /** A fresh, unguessable id for an answer's claim. */
  newToken?: () => string
}

const issueUrl = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`
const keyOf = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`

/** Hidden in the body of a request's issue: the issue's delivery names the submission it came from. */
export const requestMarker = (submissionId: string) => `<!-- aifactory:request:${submissionId} -->`

/**
 * The person a subject is, whatever their role now: a PM who created a request is its creator, and stays it after
 * becoming a requester. Null for the owner, who is no person on the list.
 */
export function personOf(subject: RouteSubject | null | undefined): number | null {
  const role = roleOf(subject)
  if (role !== 'requester' && role !== 'pm') return null
  return Number((subject as RouteSubject).id.slice('person:'.length))
}

/**
 * Fills in the issue of a request whose number was never written (GitHub opened it, the write after failed), from
 * the issue's delivery: its body carries the submission's marker. Safe to run at any time and more than once.
 */
export async function adoptPending(db: Database): Promise<void> {
  const pending = await db.select().from(businessRequest).where(isNull(businessRequest.issueNumber))
  for (const r of pending) {
    const [found] = await db
      .select({
        number: sql<string>`${ingress.payload}->'issue'->>'number'`,
        url: sql<string | null>`${ingress.payload}->'issue'->>'html_url'`,
      })
      .from(ingress)
      .where(
        and(
          sql`lower(${ingress.repository}) = lower(${r.repository})`,
          sql`strpos(${ingress.payload}->'issue'->>'body', ${requestMarker(r.submissionId)}) > 0`,
        ),
      )
      .orderBy(asc(ingress.id))
      .limit(1)
    const number = Number(found?.number)
    if (!found || !Number.isInteger(number)) continue
    await db
      .update(businessRequest)
      .set({ issueNumber: number, url: found.url ?? issueUrl(r.repository, number) })
      .where(and(eq(businessRequest.id, r.id), isNull(businessRequest.issueNumber)))
  }
}

/**
 * The board as `subject` may see it: every request for the owner and a PM, only their own for a requester. A request
 * whose issue the factory has not taken yet is queued with no task.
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
  await adoptPending(db)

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
  const sentIds = newest.length
    ? await db
        .select({ questionId: requestAnswer.questionId })
        .from(requestAnswer)
        .where(
          inArray(
            requestAnswer.questionId,
            newest.map((q) => q.id),
          ),
        )
    : []
  const sent = new Set(sentIds.map((r) => r.questionId))

  const priorities = new Map(
    (await db.select().from(requestPriority)).map((p) => [
      keyOf(p.repository, p.issueNumber),
      p.priority,
    ]),
  )

  const shaped = tasks.map((card) => {
    const list = history.get(card.id) ?? []
    const lastReleased = [...list].reverse().find((e) => e.stage === 'released')
    const shipment = shipmentOf(card.stage === 'released' ? lastReleased?.detail : null)
    const q = asked.get(card.id)
    const answered = q?.answer != null
    const column = businessColumn(card, { shipped: shipment.shipped, answered })
    return { card, list, shipment, q, answered, column }
  })
  const rounds = await passedRounds(
    db,
    shaped.flatMap(({ card, column, shipment }) =>
      column === 'live'
        ? shipment.versions.map((tag) => ({ repository: card.repository, tag }))
        : [],
    ),
  )

  const cards: BusinessCard[] = shaped.map(({ card, list, shipment, q, answered, column }) => {
    const since = columnSince(
      list,
      column,
      card.createdAt,
      answered ? q?.answeredAt?.toISOString() : undefined,
    )
    const versions = column === 'live' ? shipment.versions : []
    const round = versions
      .map((tag) => rounds.get(`${card.repository.toLowerCase()}@${tag}`))
      .find((found) => found !== undefined)
    const request = byIssue.get(keyOf(card.repository, card.issueNumber))
    const labels = [...(card.labels ?? []), ...(request ? [request.kind] : [])]
    return {
      taskId: card.id,
      repository: card.repository,
      issueNumber: card.issueNumber,
      url: card.displayIdentifier ? '' : issueUrl(card.repository, card.issueNumber),
      title: card.title,
      column,
      since,
      stalled: stalled(column, since, now),
      queuePosition: column === 'queued' ? (card.queue?.position ?? null) : null,
      question:
        column === 'needs_answer' && q
          ? { id: q.id, text: q.body, answerSent: sent.has(q.id) }
          : null,
      versions,
      releaseCheck: round ?? null,
      mayTakeMoreRounds: mayTakeMoreRounds(labels),
      priority: currentPriority(card, priorities),
      mine: me !== null && request?.personId === me,
    }
  })

  // A request the factory has not taken yet (its issue is being opened, or its delivery is on its way) is queued.
  const taken = new Set(tasks.map((card) => keyOf(card.repository, card.issueNumber)))
  for (const r of requests) {
    if (r.issueNumber !== null && taken.has(keyOf(r.repository, r.issueNumber))) continue
    const since = r.createdAt.toISOString()
    cards.push({
      taskId: null,
      repository: r.repository,
      issueNumber: r.issueNumber,
      url: r.url ?? '',
      title: r.title,
      column: 'queued',
      since,
      stalled: false,
      queuePosition: null,
      question: null,
      versions: [],
      releaseCheck: null,
      mayTakeMoreRounds: mayTakeMoreRounds([r.kind]),
      priority: null,
      mine: me !== null && r.personId === me,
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
 * The priority a card shows: the one a PM gave it on the board once GitHub took the label, else the one the scheduler
 * last read of the issue, else the labels it came with.
 */
function currentPriority(card: TaskCard, recorded: Map<string, number>): number | null {
  return (
    recorded.get(keyOf(card.repository, card.issueNumber)) ??
    card.queue?.reasons?.priority ??
    priorityOf(card.labels ?? [])
  )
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

/**
 * Opens the issue of a request as the factory's App, labelled `factory` and with its kind, in an enabled repository,
 * and records who asked. The submission is claimed first, so a retry or a second click of the same form never opens a
 * second issue: one already opened is answered again, one being opened is refused. A failure of GitHub gives the claim
 * back. A failure to write the number after GitHub opened the issue fails the call; the issue's delivery, whose body
 * carries the submission's marker, fills it in (`adoptPending`).
 */
export async function createRequest(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  input: NewRequest,
) {
  const role = roleOf(subject)
  if (!role) throw new ActionRefused('sign in to the panel')
  const problem = requestProblem(input)
  if (problem) throw new ActionRefused(problem)
  const me = personOf(subject)
  const row = await enabledRepository(deps, input.repository)
  const title = input.title.trim()
  const [claimed] = await deps.db
    .insert(businessRequest)
    .values({
      submissionId: input.submissionId,
      repository: row.fullName,
      personId: me,
      kind: input.kind,
      title,
    })
    .onConflictDoNothing()
    .returning()
  if (!claimed) {
    const [existing] = await deps.db
      .select()
      .from(businessRequest)
      .where(eq(businessRequest.submissionId, input.submissionId))
    if (!existing || existing.personId !== me)
      throw new ActionRefused('this submission is not yours')
    if (existing.issueNumber !== null)
      return {
        repository: existing.repository,
        number: existing.issueNumber,
        url: existing.url ?? issueUrl(existing.repository, existing.issueNumber),
      }
    throw new ActionRefused(
      'this request is already being created: it shows on the board once GitHub opened it',
    )
  }
  let created: { number: number; url: string }
  try {
    const { token } = await deps.github.installationToken(row.fullName)
    await readyFactoryLabel(deps, row.fullName, token)
    created = await deps.issues.createIssue(row.fullName, token, {
      title,
      body: `${input.description.trim()}\n\n---\n_Requested from the aifactory business board._\n${requestMarker(input.submissionId)}`,
      labels: [FACTORY_LABEL, KIND_LABELS[input.kind]],
    })
  } catch (error) {
    await deps.db
      .delete(businessRequest)
      .where(and(eq(businessRequest.id, claimed.id), isNull(businessRequest.issueNumber)))
    throw error
  }
  await deps.db
    .update(businessRequest)
    .set({ issueNumber: created.number, url: created.url })
    .where(eq(businessRequest.id, claimed.id))
  return { repository: row.fullName, ...created }
}

/** The task, when the subject may act on it: a requester only on a request they created. */
async function taskFor(db: Database, subject: RouteSubject | null | undefined, taskId: number) {
  const [row] = await db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new ActionRefused('there is no such request')
  const scope = creatorScope(subject)
  if ('all' in scope) return row
  if ('creator' in scope) {
    await adoptPending(db)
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
 * Answers the question a request waits on, as a comment of the App on the issue. The answer is claimed first, one per
 * question, so two answers at once cannot both be posted; a failure of GitHub gives the claim back. The comment
 * carries the claim's token and its id is recorded, and either is what lets `poll-answers` take it like an answer
 * written on GitHub, so the task leaves "Needs your answer" the same way, on its next pass.
 */
export async function answerRequest(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  taskId: number,
  questionId: number,
  text: string,
) {
  const row = await taskFor(deps.db, subject, taskId)
  if (row.source !== 'github') throw new ActionRefused('only a GitHub issue takes an answer here')
  const reply = text.trim()
  if (reply === '') throw new ActionRefused('an answer says something')
  if (reply.length > 4_000) throw new ActionRefused('the answer is longer than 4,000 characters')
  const [newest] = await deps.db
    .select()
    .from(question)
    .where(eq(question.taskId, taskId))
    .orderBy(desc(question.id))
    .limit(1)
  if (row.stage !== 'waiting' || newest?.id !== questionId || newest.answer !== null) {
    throw new ActionRefused('this question is not waiting for an answer')
  }
  const token = (deps.newToken ?? randomUUID)()
  const actor = String((subject as { actor?: string } | null | undefined)?.actor ?? subject?.id)
  const [claim] = await deps.db
    .insert(requestAnswer)
    .values({ questionId, token, actor })
    .onConflictDoNothing()
    .returning({ id: requestAnswer.id })
  if (!claim) throw new ActionRefused('this question was already answered from the board')
  let commentId: string
  try {
    const { token: ghToken } = await deps.github.installationToken(row.repository)
    commentId = await deps.api.commentOnIssue(
      row.repository,
      ghToken,
      row.issueNumber,
      [
        answerMarker(questionId),
        boardAnswerMarker(token),
        '**Answer from the business board:**',
        '',
        reply,
      ].join('\n'),
    )
  } catch (error) {
    await deps.db.delete(requestAnswer).where(eq(requestAnswer.id, claim.id))
    throw error
  }
  try {
    await deps.db.update(requestAnswer).set({ commentId }).where(eq(requestAnswer.id, claim.id))
  } catch (error) {
    // The claim's token is already in the comment: `poll-answers` trusts it without the id.
    console.warn(
      JSON.stringify({
        event: 'board_answer_id_not_recorded',
        questionId,
        commentId,
        error: String(error),
      }),
    )
  }
  return { taskId, questionId, commentId }
}

/**
 * Gives a request the `priority:N` label in place of every other label the scheduler reads as a priority
 * (`priorityOf`: `priority:0`, `Priority: 7`...), read from the issue as it is now; other labels stay. Once GitHub
 * took it, the priority is recorded, which is what the card shows.
 */
export async function setPriority(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  taskId: number,
  priority: number,
) {
  const role = roleOf(subject)
  if (role !== 'owner' && role !== 'pm') throw new ActionRefused('only a PM may change a priority')
  if (!(PRIORITIES as readonly number[]).includes(priority))
    throw new ActionRefused(`a priority is one of ${PRIORITIES.join(', ')}`)
  const row = await taskFor(deps.db, subject, taskId)
  if (row.source !== 'github') throw new ActionRefused('only a GitHub issue has labels here')
  const { token } = await deps.github.installationToken(row.repository)
  const target = `priority:${priority}`
  const labels = await deps.readLabels(row.repository, row.issueNumber, token)
  if (!labels.includes(target))
    await deps.issues.addLabels(row.repository, token, row.issueNumber, [target])
  for (const label of labels) {
    if (label !== target && priorityOf([label]) !== null)
      await deps.issues.removeLabel(row.repository, token, row.issueNumber, label)
  }
  const actor = String((subject as { actor?: string } | null | undefined)?.actor ?? subject?.id)
  const key = { repository: row.repository.toLowerCase(), issueNumber: row.issueNumber }
  await deps.db
    .insert(requestPriority)
    .values({ ...key, priority, actor })
    .onConflictDoUpdate({
      target: [requestPriority.repository, requestPriority.issueNumber],
      set: { priority, actor, at: new Date() },
    })
  return { taskId, priority }
}
