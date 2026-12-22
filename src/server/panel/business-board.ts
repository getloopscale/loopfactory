import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm'
import type { RouteSubject } from 'loopzero/server/define'

import type { Database } from '../db'
import {
  businessRequest,
  question,
  releaseCheckJourney,
  releaseCheckRound,
  repository,
  requestAnswer,
  stageEvent,
  task,
} from '../db/schema'
import { answerMarker } from '../factory/waiting'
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
  stalled,
  type BusinessBoardView,
  type BusinessCard,
  type BusinessRoundView,
  type RequestKind,
} from '../../shared/business-board'
import type { Stage, TaskCard } from '../../shared/panel'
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
}

const issueUrl = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`
const keyOf = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`

/** The person a subject is, or null for the owner. */
function personOf(subject: RouteSubject | null | undefined): number | null {
  const scope = creatorScope(subject)
  return 'creator' in scope ? scope.creator : null
}

/**
 * The board as `subject` may see it: every request for the owner and a PM, only their own for a requester. A request
 * whose issue the factory has not taken yet is queued with no task. Reads only.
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
  const byIssue = new Map(requests.map((r) => [keyOf(r.repository, r.issueNumber), r]))

  const every = [...(await listTasks(db)), ...(await listCancelled(db))]
  const tasks = every.filter(
    (card) => 'all' in scope || byIssue.has(keyOf(card.repository, card.issueNumber)),
  )
  const ids = tasks.map((card) => card.id)

  const events = ids.length
    ? await db
        .select({ taskId: stageEvent.taskId, stage: stageEvent.stage, at: stageEvent.at })
        .from(stageEvent)
        .where(inArray(stageEvent.taskId, ids))
        .orderBy(asc(stageEvent.id))
    : []
  const history = new Map<number, { stage: Stage; at: string }[]>()
  for (const e of events) {
    const list = history.get(e.taskId) ?? []
    list.push({ stage: e.stage, at: e.at.toISOString() })
    history.set(e.taskId, list)
  }

  const waiting = tasks.filter((card) => card.stage === 'waiting').map((card) => card.id)
  const questions = waiting.length
    ? await db
        .select({
          id: question.id,
          taskId: question.taskId,
          body: question.body,
          answered: requestAnswer.id,
        })
        .from(question)
        .leftJoin(requestAnswer, eq(requestAnswer.questionId, question.id))
        .where(and(inArray(question.taskId, waiting), isNull(question.answer)))
        .orderBy(asc(question.id))
    : []
  // A task waits on its newest question only (`waiting.ts`).
  const asked = new Map(questions.map((q) => [q.taskId, q]))

  const rounds = await passedRounds(db, tasks)

  const cards: BusinessCard[] = tasks.map((card) => {
    const column = businessColumn(card)
    const since = columnSince(history.get(card.id) ?? [], column, card.createdAt)
    const q = column === 'needs_answer' ? asked.get(card.id) : undefined
    const version = column === 'live' ? (card.release?.tag ?? null) : null
    const round = version ? rounds.get(`${card.repository.toLowerCase()}@${version}`) : undefined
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
      question: q ? { id: q.id, text: q.body, answered: q.answered !== null } : null,
      version,
      releaseCheck: round ?? null,
      mayTakeMoreRounds: mayTakeMoreRounds(labels),
      priority: card.queue?.reasons?.priority ?? priorityOf(labels),
      mine: me !== null && request?.personId === me,
    }
  })

  // A request the factory has not taken yet (its issue's delivery is on its way) is shown queued, with no place.
  const taken = new Set(tasks.map((card) => keyOf(card.repository, card.issueNumber)))
  for (const r of requests) {
    if (taken.has(keyOf(r.repository, r.issueNumber))) continue
    const since = r.createdAt.toISOString()
    cards.push({
      taskId: null,
      repository: r.repository,
      issueNumber: r.issueNumber,
      url: r.url,
      title: r.title,
      column: 'queued',
      since,
      stalled: false,
      queuePosition: null,
      question: null,
      version: null,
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
  return {
    role: role === 'owner' ? 'owner' : role,
    cards,
    repositories: enabled.map((r) => r.fullName),
  }
}

/** The passed Release check rounds of the versions the cards shipped in, by `<repository>@<tag>`. */
async function passedRounds(db: Database, cards: TaskCard[]) {
  const tags = [...new Set(cards.flatMap((card) => (card.release ? [card.release.tag] : [])))]
  const found = new Map<string, { roundId: number; passedAt: string }>()
  if (tags.length === 0) return found
  const rows = await db
    .select()
    .from(releaseCheckRound)
    .where(and(inArray(releaseCheckRound.tag, tags), eq(releaseCheckRound.state, 'passed')))
  for (const r of rows) {
    found.set(`${r.repository.toLowerCase()}@${r.tag}`, {
      roundId: r.id,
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
 * and records who asked. The record is keyed by the issue, so the task the webhook makes finds it in either order.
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
  const row = await enabledRepository(deps, input.repository)
  const { token } = await deps.github.installationToken(row.fullName)
  await readyFactoryLabel(deps, row.fullName, token)
  const created = await deps.issues.createIssue(row.fullName, token, {
    title: input.title.trim(),
    body: `${input.description.trim()}\n\n---\n_Requested from the aifactory business board._`,
    labels: [FACTORY_LABEL, KIND_LABELS[input.kind]],
  })
  await deps.db
    .insert(businessRequest)
    .values({
      repository: row.fullName,
      issueNumber: created.number,
      personId: personOf(subject),
      kind: input.kind,
      title: input.title.trim(),
      url: created.url,
    })
    .onConflictDoNothing()
  return { repository: row.fullName, ...created }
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
          eq(businessRequest.repository, row.repository),
          eq(businessRequest.issueNumber, row.issueNumber),
          eq(businessRequest.personId, scope.creator),
        ),
      )
    if (own) return row
  }
  throw new ActionRefused('there is no such request')
}

/**
 * Answers the question a request waits on, as a comment of the App on the issue. The comment's id is recorded with
 * the question (`request_answer`), which is what lets `poll-answers` take it like an answer written on GitHub; the
 * task leaves "Needs your answer" the same way, on the next pass. One answer per question from the board.
 */
export async function answerRequest(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  taskId: number,
  questionId: number,
  text: string,
) {
  const row = await taskFor(deps.db, subject, taskId)
  const reply = text.trim()
  if (reply === '') throw new ActionRefused('an answer says something')
  if (reply.length > 4_000) throw new ActionRefused('the answer is longer than 4,000 characters')
  const [asked] = await deps.db.select().from(question).where(eq(question.id, questionId))
  const [newer] = await deps.db
    .select({ id: question.id })
    .from(question)
    .where(eq(question.taskId, taskId))
    .orderBy(desc(question.id))
    .limit(1)
  if (
    row.stage !== 'waiting' ||
    !asked ||
    asked.taskId !== taskId ||
    asked.answer !== null ||
    newer?.id !== asked.id
  ) {
    throw new ActionRefused('this question is not waiting for an answer')
  }
  const [already] = await deps.db
    .select({ id: requestAnswer.id })
    .from(requestAnswer)
    .where(eq(requestAnswer.questionId, questionId))
  if (already) throw new ActionRefused('this question was already answered from the board')
  const { token } = await deps.github.installationToken(row.repository)
  const commentId = await deps.api.commentOnIssue(
    row.repository,
    token,
    row.issueNumber,
    [answerMarker(questionId), '**Answer from the business board:**', '', reply].join('\n'),
  )
  const actor = String((subject as { actor?: string } | null | undefined)?.actor ?? subject?.id)
  await deps.db.insert(requestAnswer).values({ questionId, commentId, actor }).onConflictDoNothing()
  return { taskId, questionId, commentId }
}

/** Gives a request the `priority:N` label in place of any other: the scheduler reads it on its next pass. */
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
  await deps.issues.addLabels(row.repository, token, row.issueNumber, [`priority:${priority}`])
  for (const other of PRIORITIES) {
    if (other !== priority)
      await deps.issues.removeLabel(row.repository, token, row.issueNumber, `priority:${other}`)
  }
  return { taskId, priority }
}
