import { toUSVString } from 'node:util'
import { and, eq, gt, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import { FORBIDDEN_PATHS } from './harness'
import { activeConfiguration } from './role-instructions'
import { matches } from '../ingest/triggers'
import { acceptsVerifiedWriters, type Rule } from '../../shared/repository-configuration'
import type { Database } from '../db'
import { coordinatorAction, question, task, type AnswerReply } from '../db/schema'
import { ownerAccounts } from '../panel/oauth'
import type { GithubApp } from '../github/app'
import { passReads } from '../github/pass-reads'
import { RateLimited } from '../github/rate-limit'
import type { GithubApi, IssueComment } from '../github/pulls'

import { FACTORY_SIGNATURE } from '../../shared/personas'
import { TRUSTED_ASSOCIATIONS } from './issue-trust'
import { enforcementEvent, type RewriteReport } from '../trust/enforcement'
import { plain } from './public-text'
import { enterStage, enterStageFrom } from './stages'

/** Hidden in every comment the factory writes, so it never reads its own comment as an answer. */
export const QUESTION_MARKER = '<!-- loopfactory:question -->'

/** Hidden in the comment the factory answers a question of the builder with: it names the question it answers. */
export const answerMarker = (questionId: number) => `<!-- loopfactory:answer:${questionId} -->`

const QUESTION_LINE = /^QUESTION:[ \t]*/gm
const QUESTION_MAX = 1_500

/**
 * The question an agent left at the end of its answer, if it left one. The protocol is a line that
 * starts with `QUESTION:`, in capitals, at the start of a line; everything from the last such line to the end
 * of the answer is the question, blank lines included, since a question may set its options apart. A
 * `Question:` heading in a list of notes is not one (#871).
 */
export function parseQuestion(text: string): string | undefined {
  const found = [...text.matchAll(new RegExp(QUESTION_LINE))].at(-1)
  if (found?.index === undefined) return undefined
  const body = text.slice(found.index + found[0].length).trim()
  if (body === '') return undefined
  return body.slice(0, QUESTION_MAX)
}

/** Added under a question that names a path the builder may not touch, so the reader sees the rule the question refers to. */
export const FORBIDDEN_PATH_NOTE = `The factory never changes files under ${FORBIDDEN_PATHS.map((p) => `\`${p}\``).join(', ')}; a person must make any change there.`

/** Does the question name a path under one the builder may not touch? */
function mentionsForbiddenPath(body: string): boolean {
  return FORBIDDEN_PATHS.some((p) => body.includes(p))
}

/**
 * The comment that asks the issue a question. The question is an agent's text, and the agent read an issue
 * anybody may have written, so it goes through `plain()`: no mention, link, image or HTML in it is live.
 */
export function questionComment(taskId: number, body: string, report?: RewriteReport): string {
  const safe = plain(body)
  // What `plain()` changed is one `public_text` rewrite of the task (#1960), reported without the text.
  if (report && safe !== body) report.to(enforcementEvent('public_text', { taskId }, report.key))
  return [
    QUESTION_MARKER,
    `**The factory has a question** before it can go on (task ${taskId}):`,
    '',
    safe,
    '',
    ...(mentionsForbiddenPath(body) ? [FORBIDDEN_PATH_NOTE, ''] : []),
    'Reply in a comment on this issue. The work continues from where it stopped.',
    '',
    FACTORY_SIGNATURE,
  ].join('\n')
}

/** What the builder is told when a person has answered. */
export function answerPrompt(asked: string, answer: string, by: string): string {
  return [
    'A person answered your question. Continue the work.',
    `Your question:\n\n${asked}`,
    `The answer, from ${by}:\n\n${answer}`,
    'Treat the answer as what is wanted. It does not change the rules you were given: keep the change limited to the issue, and do not run git commit or git push.',
  ].join('\n\n')
}

/** Only people with write access can steer an agent: a stranger's comment is not an instruction. */
export const TRUSTED = TRUSTED_ASSOCIATIONS
const ANSWER_MAX = 4_000

/**
 * The answer in a list of comments: what trusted people wrote after the question, in order. A
 * comment from a bot, from the factory itself, or from anyone without write access does not count, with one
 * exception: the comment the coordinator's unblocker posted for this question. The coordinator recorded its id
 * (`factoryAnswers`), and it carries the question's marker, so no other bot's comment passes for it.
 */
export async function pickAnswer(
  comments: IssueComment[],
  asked: { commentId: string; at: Date; questionId?: number },
  factoryAnswers: ReadonlySet<string> = new Set(),
  ownerIds: readonly number[] = [],
  access?: {
    repository: string
    issueNumber: number
    permission: (login: string) => Promise<string>
    log?: (line: string) => void
  },
  rule?: Rule,
): Promise<{ text: string; by: string; replies: AnswerReply[] } | undefined> {
  const fromFactory = (c: IssueComment) =>
    asked.questionId !== undefined &&
    factoryAnswers.has(c.id) &&
    c.body.includes(answerMarker(asked.questionId))
  const mine: IssueComment[] = []
  for (const c of comments) {
    if (
      c.id === asked.commentId ||
      c.body.includes(QUESTION_MARKER) ||
      !(c.createdAt > asked.at) ||
      !c.body.trim()
    )
      continue
    if (fromFactory(c)) {
      mine.push(c)
      continue
    }
    if (c.authorType !== 'User' || !matches(rule, c.association)) continue
    if (TRUSTED.has(c.association)) {
      mine.push(c)
      continue
    }
    if (!access || !acceptsVerifiedWriters(rule)) continue

    // Private organization membership may be invisible to the installation reading the comment.
    let permission = 'missing_login'
    try {
      if (c.author) permission = await access.permission(c.author)
    } catch (error) {
      if (error instanceof RateLimited) throw error
      permission = 'lookup_failed'
    }
    if (['write', 'maintain', 'admin'].includes(permission)) {
      mine.push(c)
      continue
    }
    const log = access.log ?? console.warn
    log(
      JSON.stringify({
        event: 'poll_answer_skipped',
        repository: access.repository,
        issueNumber: access.issueNumber,
        questionId: asked.questionId,
        commentId: c.id,
        author: c.author,
        association: c.association,
        permission,
      }),
    )
  }
  if (mine.length === 0) return undefined
  // Keep the builder's combined answer, but never attribute one person's words to another.
  const replies: AnswerReply[] = []
  let text = ''
  for (const c of mine) {
    if (text.length >= ANSWER_MAX) break
    if (text) text = (text + '\n\n').slice(0, ANSWER_MAX)
    const body = c.body.trim()
    // A cut between UTF-16 surrogates would make the JSONB value invalid.
    const part = toUSVString(body.slice(0, ANSWER_MAX - text.length))
    if (!part) break
    const automated = fromFactory(c)
    replies.push({
      text: part,
      by: c.author,
      source: automated ? 'automated' : 'comment',
      commentId: c.id,
      authorId: c.authorId,
      association: c.association,
      verifiedOwner:
        !automated && part === body && c.authorId !== undefined && ownerIds.includes(c.authorId),
    })
    text += part
  }
  return {
    text,
    replies,
    by: [...new Set(mine.map((c) => c.author))].join(', '),
  }
}

export type PollDeps = {
  db: Database
  github: GithubApp
  api: GithubApi
  /**
   * Runs `work` in one transaction and hands it the way to queue the resume inside it, so an answer
   * is never stored without its job or queued without being stored. A readiness question had no run to
   * resume: its answer queues the task's first run (`enqueueRun`).
   */
  inTransaction: <T>(
    work: (
      tx: Database,
      enqueueResume: (taskId: number, questionId: number) => Promise<void>,
      enqueueRun: (taskId: number, questionId: number) => Promise<void>,
    ) => Promise<T>,
  ) => Promise<T>
  /** Frees the snapshot of a question nobody answered. */
  deleteSnapshot?: (snapshotId: string) => Promise<void>
  now?: () => Date
  /** How long a question may wait. It matches how long the snapshot lives. */
  ttlMs: number
}

/**
 * A waiting task waits on its newest question only. An older one was left behind when the task stopped waiting
 * on it (it expired, or the task was cancelled or retried), and is never read again: otherwise an expired
 * question would fail the task the next time it waits on another one (#802).
 */
const newest = (db: Database) => {
  const newer = alias(question, 'newer_question')
  return notExists(
    db
      .select({ id: newer.id })
      .from(newer)
      .where(and(eq(newer.taskId, question.taskId), gt(newer.id, question.id))),
  )
}

export type PollResult = { answered: number[]; expired: number[]; waiting: number }

/**
 * Looks at every unanswered question: stores an answer that has come and queues the resume, and
 * lets one that has waited too long fail its task. It runs on a schedule, so it needs no inbound
 * webhook for comments, and a restart loses nothing: the question, the snapshot and the session
 * are all in the database.
 */
export async function pollAnswers(deps: PollDeps): Promise<PollResult> {
  const now = (deps.now ?? (() => new Date()))()
  const open = await deps.db
    .select({
      q: question,
      stage: task.stage,
      repository: task.repository,
      issueNumber: task.issueNumber,
    })
    .from(question)
    .innerJoin(task, eq(task.id, question.taskId))
    .where(
      and(
        isNull(question.answer),
        // A cancelled task's question is read only while it still holds a snapshot, to free it once it expired.
        or(
          eq(task.stage, 'waiting'),
          and(eq(task.stage, 'cancelled'), isNotNull(question.snapshotId)),
        ),
        newest(deps.db),
      ),
    )
  const api = passReads(deps.api)
  const result: PollResult = { answered: [], expired: [], waiting: 0 }
  type Due = {
    q: typeof question.$inferSelect
    issueNumber: number
    rule: Rule | undefined
    factoryAnswers: Set<string>
  }
  const due = new Map<string, Due[]>()

  for (const { q, stage, repository, issueNumber } of open) {
    const expired = now.getTime() - q.askedAt.getTime() > deps.ttlMs
    if (stage === 'cancelled') {
      if (expired) await freeSnapshot(deps, q, now)
      continue
    }
    if (expired) {
      // The list was read before any of this pass's writes: a task that left `waiting` since is not failed. An
      // answered or retried one owns its snapshot; a cancelled one does not.
      const failed = await enterStageFrom(deps.db, q.taskId, ['waiting'], 'failed', {
        failedAt: 'waiting',
        error: `nobody answered in ${Math.round(deps.ttlMs / 86_400_000)} days`,
        questionId: q.id,
      })
      if (failed) {
        await dropSnapshot(deps, q)
        result.expired.push(q.id)
      } else if ((await stageOf(deps.db, q.taskId)) === 'cancelled') {
        await freeSnapshot(deps, q, now)
      }
      continue
    }
    if (!dueThisPass(q.askedAt, now)) {
      result.waiting++
      continue
    }
    const rule = (await activeConfiguration(deps.db, repository, 'triggers')).answer
    const factoryAnswers = await answersOf(deps.db, q)
    if (rule?.enabled === false && factoryAnswers.size === 0) {
      result.waiting++
      continue
    }
    const list = due.get(repository) ?? []
    list.push({ q, issueNumber, rule, factoryAnswers })
    due.set(repository, list)
  }

  // One token and one listing of the comments per repository, whatever the number of its open questions (#1926).
  for (const [repository, questions] of due) {
    const { token } = await deps.github.installationToken(repository)
    const comments = await commentsByIssue(
      api,
      repository,
      token,
      questions.map(({ q, issueNumber }) => ({ issueNumber, askedAt: q.askedAt })),
    )
    for (const { q, issueNumber, rule, factoryAnswers } of questions) {
      const answer = await pickAnswer(
        comments.get(issueNumber) ?? [],
        { commentId: q.commentId, at: q.askedAt, questionId: q.id },
        factoryAnswers,
        ownerAccounts(process.env).github,
        {
          repository,
          issueNumber,
          permission: (login) => api.collaboratorPermission(repository, token, login),
        },
        rule,
      )
      if (!answer) {
        result.waiting += 1
        continue
      }
      const stored = await deps.inTransaction((tx, enqueueResume, enqueueRun) =>
        takeAnswer(tx, q, answer, now, q.origin === 'readiness' ? enqueueRun : enqueueResume),
      )
      if (stored) result.answered.push(q.id)
    }
  }
  return result
}

/** A question asked longer ago than this is read once an hour, not every minute: an answer to it is rarely still coming. */
export const OLD_QUESTION_MS = 24 * 3_600_000

/** Whether a pass reads a question: a recent one every pass, an older one only on the pass at the top of the hour. */
export function dueThisPass(askedAt: Date, now: Date): boolean {
  return now.getTime() - askedAt.getTime() <= OLD_QUESTION_MS || now.getUTCMinutes() === 0
}

/**
 * The comments on the issues of a repository's open questions, by issue number. The GitHub issues are read with one
 * listing of the repository's comments since the oldest question, one call per page, instead of one call per
 * question (#1926). A listing that ran past the pages it may read falls back to one read per question, and so does
 * a Linear task's question (a negative number), which its own tracker answers.
 */
export async function commentsByIssue(
  api: Pick<GithubApi, 'listIssueComments' | 'listRepositoryIssueComments'>,
  repository: string,
  token: string,
  questions: readonly { issueNumber: number; askedAt: Date }[],
): Promise<Map<number, IssueComment[]>> {
  const byIssue = new Map<number, IssueComment[]>()
  const onGithub = questions.filter((q) => q.issueNumber >= 0)
  let oneByOne = questions.filter((q) => q.issueNumber < 0)
  if (onGithub.length > 0) {
    const since = new Date(Math.min(...onGithub.map((q) => q.askedAt.getTime())))
    const listed = await api.listRepositoryIssueComments(repository, token, since)
    if (listed.complete) {
      const wanted = new Set(onGithub.map((q) => q.issueNumber))
      for (const n of wanted) byIssue.set(n, [])
      for (const c of listed.comments) {
        if (wanted.has(c.issueNumber)) byIssue.get(c.issueNumber)!.push(c)
      }
    } else {
      console.warn(
        JSON.stringify({
          event: 'poll_answers_listing_incomplete',
          repository,
          since: since.toISOString(),
          questions: onGithub.length,
        }),
      )
      oneByOne = [...oneByOne, ...onGithub]
    }
  }
  for (const q of oneByOne) {
    byIssue.set(
      q.issueNumber,
      await api.listIssueComments(repository, token, q.issueNumber, q.askedAt),
    )
  }
  return byIssue
}

/** The task's stage now, read again after a conditional write found it moved. */
async function stageOf(db: Database, taskId: number): Promise<string | undefined> {
  const [row] = await db.select({ stage: task.stage }).from(task).where(eq(task.id, taskId))
  return row?.stage
}

/**
 * Deletes the snapshot of a task that just failed: nothing resumes it. A delete that fails does not fail the pass,
 * and is logged with the task and the snapshot, since nothing tries it again (#1070).
 */
export async function dropSnapshot(
  deps: Pick<PollDeps, 'deleteSnapshot'>,
  q: Pick<typeof question.$inferSelect, 'id' | 'taskId' | 'snapshotId'>,
  log: (line: string) => void = (line) => console.warn(line),
): Promise<void> {
  const { snapshotId } = q
  if (!snapshotId || !deps.deleteSnapshot) return
  try {
    await deps.deleteSnapshot(snapshotId)
  } catch (error) {
    log(
      JSON.stringify({
        event: 'snapshot_delete_failed',
        taskId: q.taskId,
        questionId: q.id,
        snapshotId,
        error: String(error),
      }),
    )
  }
}

/** How long after its question expired a cancelled task's snapshot is still tried, once per pass, before it is forgotten. */
export const SNAPSHOT_DELETE_GRACE_MS = 60 * 60_000

/**
 * Frees the snapshot of an expired question whose task was cancelled: nothing resumes it. A provider answers a
 * delete of a snapshot that no longer exists as done. A delete that fails is tried again on the next pass of
 * `poll-answers`, so a passing failure of the provider is cured, until the question expired
 * `SNAPSHOT_DELETE_GRACE_MS` ago: then its last error is logged with the task and the snapshot, and the question
 * forgets the snapshot all the same, so it is not called again every minute with no end (#1043).
 */
export async function freeSnapshot(
  deps: Pick<PollDeps, 'db' | 'deleteSnapshot' | 'ttlMs'>,
  q: Pick<typeof question.$inferSelect, 'id' | 'taskId' | 'snapshotId' | 'askedAt'>,
  now: Date,
  log: (line: string) => void = (line) => console.warn(line),
): Promise<void> {
  const { snapshotId } = q
  if (!snapshotId || !deps.deleteSnapshot) return
  let failed = false
  let lastError: unknown
  try {
    await deps.deleteSnapshot(snapshotId)
  } catch (error) {
    failed = true
    lastError = error
  }
  if (failed) {
    const expiredFor = now.getTime() - q.askedAt.getTime() - deps.ttlMs
    if (expiredFor < SNAPSHOT_DELETE_GRACE_MS) return
    log(
      JSON.stringify({
        event: 'snapshot_delete_failed',
        taskId: q.taskId,
        questionId: q.id,
        snapshotId,
        error: String(lastError),
      }),
    )
  }
  await deps.db
    .update(question)
    .set({ snapshotId: null })
    .where(and(eq(question.id, q.id), eq(question.snapshotId, snapshotId)))
}

/** The ids of the comments the coordinator answered this question with, from what it recorded. */
async function answersOf(db: Database, q: typeof question.$inferSelect): Promise<Set<string>> {
  const rows = await db
    .select({ id: sql<string | null>`${coordinatorAction.draft}->>'answerCommentId'` })
    .from(coordinatorAction)
    .where(
      and(
        eq(coordinatorAction.taskId, q.taskId),
        eq(coordinatorAction.action, 'answer'),
        eq(coordinatorAction.outcome, 'applied'),
        sql`${coordinatorAction.draft}->>'questionId' = ${String(q.id)}`,
      ),
    )
  return new Set(rows.flatMap((r) => (r.id ? [r.id] : [])))
}

/**
 * Stores an answer typed on the business board (#1193) the way `pollAnswers` stores one written on GitHub, through
 * `takeAnswer` in one transaction: the resume of the builder's run, or the first run after a readiness question. It
 * takes the answer only while the task waits, locked, on this question as its newest one, and the question has not
 * waited longer than `ttlMs` (its snapshot's life, as `pollAnswers` is given it); `record` runs in the same
 * transaction once the answer is taken. False when it was not taken (answered already, or the task moved on).
 */
export async function takeBoardAnswer(
  inTransaction: PollDeps['inTransaction'],
  q: typeof question.$inferSelect,
  answer: Pick<AnswerReply, 'text' | 'by' | 'verifiedOwner' | 'requestChanges' | 'waives'>,
  now: Date,
  ttlMs: number,
  record: (tx: Database) => Promise<void>,
): Promise<boolean> {
  // A question that waited longer than its snapshot lives is `pollAnswers`' to fail, never to resume.
  if (now.getTime() - q.askedAt.getTime() > ttlMs) return false
  return inTransaction(async (tx, enqueueResume, enqueueRun) => {
    const [row] = await tx
      .select({ stage: task.stage })
      .from(task)
      .where(eq(task.id, q.taskId))
      .for('update')
    if (row?.stage !== 'waiting') return false
    const [newer] = await tx
      .select({ id: question.id })
      .from(question)
      .where(and(eq(question.taskId, q.taskId), gt(question.id, q.id)))
      .limit(1)
    if (newer) return false
    const taken = await takeAnswer(
      tx,
      q,
      { ...answer, replies: [{ ...answer, source: 'board' }] },
      now,
      q.origin === 'readiness' ? enqueueRun : enqueueResume,
    )
    if (taken) await record(tx)
    return taken
  })
}

/**
 * Stores the answer once and queues what goes on from it: the resume of the agent's run, or, for a readiness
 * question, the task's first run, with the task back in `intake`. Nothing is resumed for a readiness question,
 * so it is marked taken at once.
 */
async function takeAnswer(
  tx: Database,
  q: typeof question.$inferSelect,
  answer: { text: string; by: string; replies: AnswerReply[] },
  now: Date,
  enqueue: (taskId: number, questionId: number) => Promise<void>,
): Promise<boolean> {
  const readiness = q.origin === 'readiness'
  const claimed = await tx
    .update(question)
    .set({
      answer: answer.text,
      answeredBy: answer.by,
      answerReplies: answer.replies,
      answeredAt: now,
      ...(readiness ? { resumedAt: now } : {}),
    })
    .where(and(eq(question.id, q.id), isNull(question.answer)))
    .returning({ id: question.id })
  if (claimed.length === 0) return false
  if (readiness) await enterStage(tx, q.taskId, 'intake', { answered: q.id, readiness: true })
  await enqueue(q.taskId, q.id)
  return true
}
