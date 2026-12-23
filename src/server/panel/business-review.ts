import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { RouteSubject } from 'loopzero/server/define'

import {
  REVIEW_NOTE_LIMIT,
  shipmentOf,
  type LiveReviewResult,
  type RequestKind,
} from '../../shared/business-board'
import type { Database } from '../db'
import { businessRequest, businessReview, stageEvent, task } from '../db/schema'
import { byFactory } from '../factory/issue-trust'
import { plain } from '../factory/public-text'
import { outcome } from '../factory/transitions'
import { ActionRefused } from './actions'
import {
  actorOf,
  CLAIM_WAIT_MS,
  refusedByGithub,
  requestDigest,
  taskFor,
  type BusinessDeps,
} from './business-board'
import { roleOf } from './policy'
import { enabledRepository, FACTORY_LABEL, readyFactoryLabel } from './work'

type Review = typeof businessReview.$inferSelect
type Decision = { kind: 'accept' } | { kind: 'changes'; note: string }
type Issue = { number: number; url: string }
const now = (deps: BusinessDeps) => deps.now?.() ?? new Date()
const marker = (id: string) => `<!-- aifactory:live-review:${id} -->`

/** Only our final, standalone footer identifies a submission. A quoted marker is not a footer. */
export function reviewMarked(body: string, id: string) {
  const text = body.trimEnd()
  return (
    text.endsWith('\n\n' + marker(id)) &&
    text.indexOf('<!-- aifactory:live-review:') === text.length - marker(id).length
  )
}

async function latest(db: Database, taskId: number) {
  const [row] = await db
    .select()
    .from(businessReview)
    .where(eq(businessReview.taskId, taskId))
    .orderBy(desc(businessReview.id))
    .limit(1)
  return row as Review | undefined
}

const uncertain = () =>
  new ActionRefused('Cannot tell which issue GitHub opened for this review. Ask the owner.')

/** Never infer absence from a missing marker on an otherwise unaccounted-for App issue. */
async function findSubmission(
  deps: BusinessDeps,
  repo: string,
  token: string,
  row: Review,
): Promise<Issue | undefined> {
  if (deps.botUserId === undefined) throw uncertain()
  const skew = 5 * 60_000
  const from = new Date(row.at.getTime() - skew)
  const ours = (await deps.listIssuesSince(repo, from, token)).filter(
    (i) => byFactory(i.authorId, deps.botUserId) && i.createdAt >= from,
  )
  const matches = ours.filter((i) =>
    reviewMarked(i.body.replaceAll('\r\n', '\n'), row.submissionId!),
  )
  if (matches.length > 1) throw uncertain()
  const [found] = matches
  if (found)
    return { number: found.number, url: `https://github.com/${repo}/issues/${found.number}` }
  const known = await deps.db
    .select({ number: businessRequest.issueNumber })
    .from(businessRequest)
    .where(sql`lower(${businessRequest.repository})=lower(${repo})`)
  const recorded = new Set(known.map((r) => r.number))
  if (
    ours.some(
      (i) =>
        i.createdAt.getTime() <= row.claimedAt!.getTime() + CLAIM_WAIT_MS + skew &&
        !recorded.has(i.number),
    )
  )
    throw uncertain()
}

/** Called under the original task's lock. Only confirmed follow-ups enter the ordinary request queue. */
async function confirm(
  db: Database,
  repo: string,
  original: number,
  row: Review,
  issue: Issue,
  submissionId: string,
): Promise<LiveReviewResult> {
  const [source] = await db
    .select()
    .from(businessRequest)
    .where(
      and(
        sql`lower(${businessRequest.repository})=lower(${repo})`,
        eq(businessRequest.issueNumber, original),
      ),
    )
  if (issue.number === original) throw uncertain()
  const [conflict] = await db
    .select({ id: businessRequest.id })
    .from(businessRequest)
    .where(
      and(
        sql`lower(${businessRequest.repository})=lower(${repo})`,
        eq(businessRequest.issueNumber, issue.number),
      ),
    )
  if (conflict) throw uncertain()
  const kind = (source?.kind ?? 'feature') as RequestKind
  const [request] = await db
    .insert(businessRequest)
    .values({
      repository: repo,
      issueNumber: issue.number,
      url: issue.url,
      personId: source?.personId ?? null,
      kind,
      title: row.title!,
      submissionId: 'live-review:' + row.submissionId!,
      digest: requestDigest({ repository: repo, kind, title: row.title!, description: row.note! }),
      createdAt: row.at,
      claimedAt: row.claimedAt!,
    })
    .onConflictDoNothing()
    .returning({ id: businessRequest.id })
  if (!request) throw uncertain()
  await db
    .update(businessReview)
    .set({ requestId: request.id })
    .where(eq(businessReview.id, row.id))
  return { kind: 'changes', ...issue, reused: row.submissionId !== submissionId }
}

export async function reviewLive(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  taskId: number,
  input: Decision,
): Promise<LiveReviewResult> {
  const role = roleOf(subject)
  if (!role || role === 'viewer') throw new ActionRefused('You cannot review this request')
  const original = await taskFor(deps.db, subject, taskId)
  const [release] = await deps.db
    .select()
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'released')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  const shipment = shipmentOf(release?.detail as Record<string, unknown> | undefined)
  if (outcome(original, 'review_live').kind !== 'action' || !shipment.shipped)
    throw new ActionRefused('Only live requests can be reviewed')
  const actor = actorOf(subject)
  // Lock the task, which exists even before the first review. No network read holds a database lock.
  const locked = <T>(work: (db: Database, current: Review | undefined) => Promise<T>) =>
    deps.db.transaction(async (tx) => {
      const [current] = await tx.select().from(task).where(eq(task.id, taskId)).for('update')
      if (!current || outcome(current, 'review_live').kind !== 'action')
        throw new ActionRefused('Only live requests can be reviewed')
      return work(tx, await latest(tx, taskId))
    })
  if (input.kind === 'accept')
    return locked(async (db, current) => {
      if (current && current.note !== null)
        throw new ActionRefused('Changes have already been requested')
      const row =
        current ??
        (
          await db
            .insert(businessReview)
            .values({ taskId, actor, at: now(deps) })
            .returning()
        )[0]
      return { kind: 'accepted' as const, actor: row.actor, at: row.at.toISOString() }
    })
  if (original.source !== 'github') throw new ActionRefused('Changes require a GitHub issue')
  const note = input.note.trim()
  if (!note || note.length > REVIEW_NOTE_LIMIT)
    throw new ActionRefused(`Describe the changes in 1 to ${REVIEW_NOTE_LIMIT} characters`)
  const { fullName: repo } = await enabledRepository(deps, original.repository)
  const { token } = await deps.github.installationToken(repo)
  const title = `Changes to #${original.issueNumber} (${shipment.versions.join(', ')})`
  // Only this call's own submission contains the note it supplied. A retry can finish
  // another caller's write, including one never seen on the caller's copy of the board.
  const submissionId = randomUUID()
  const linked = async (db: Database, requestId: number) => {
    const [request] = await db
      .select()
      .from(businessRequest)
      .where(eq(businessRequest.id, requestId))
    return {
      kind: 'changes' as const,
      number: request.issueNumber!,
      url: request.url!,
      reused: request.submissionId !== 'live-review:' + submissionId,
    }
  }
  const finish = (db: Database, row: Review, issue: Issue) =>
    confirm(db, repo, original.issueNumber, row, issue, submissionId)
  let waits = 0
  for (;;) {
    const seen = await latest(deps.db, taskId)
    if (seen?.note === null) throw new ActionRefused('Already accepted')
    let open: LiveReviewResult | undefined
    let found: Issue | undefined
    let readFailure: { error: unknown } | undefined
    const expired = seen && now(deps).getTime() - seen.claimedAt!.getTime() >= CLAIM_WAIT_MS
    try {
      if (seen?.requestId) {
        const existing = await linked(deps.db, seen.requestId)
        const issue = await deps.readIssue(repo, existing.number, token)
        if (issue.state === 'open') open = existing
        else if (issue.state !== 'closed') throw uncertain()
      } else if (seen) {
        // Give the writer a chance to commit before asking GitHub about a lost answer.
        if (!expired && !seen.responseLost && waits++ < 20) {
          await pause(100)
          continue
        }
        found = await findSubmission(deps, repo, token, seen)
      }
    } catch (error) {
      readFailure = { error }
    }
    const step = await locked(async (db, current) => {
      // Even the last waiter must restart on a changed generation. An old negative read says
      // nothing about the new writer, whose GitHub response may itself have been lost.
      if (current?.requestId && current.requestId !== seen?.requestId)
        return { result: await linked(db, current.requestId) }
      if (
        current?.id !== seen?.id ||
        current?.responseLost !== seen?.responseLost ||
        current?.claimedAt?.getTime() !== seen?.claimedAt?.getTime() ||
        current?.requestId !== seen?.requestId
      )
        return
      if (readFailure) throw readFailure.error
      if (open) return { result: open }
      const at = now(deps)
      if (current && !current.requestId) {
        if (found) return { result: await finish(db, current, found) }
        // A negative read cannot rule out a POST still in flight, even after its deadline.
        // Only a writer that returned without an answer has relinquished its claim.
        if (!expired || !current.responseLost)
          throw new ActionRefused('This follow-up is still opening. Try again shortly.')
        const [claim] = await db
          .update(businessReview)
          .set({ claimedAt: at, responseLost: false })
          .where(eq(businessReview.id, current.id))
          .returning()
        return { claim }
      }
      const [claim] = await db
        .insert(businessReview)
        .values({ taskId, actor, at, claimedAt: at, title, note, submissionId })
        .returning()
      return { claim }
    })
    if (!step) {
      // A replacement writer gets its own bounded wait.
      waits = 0
      continue
    }
    if (step.result) return step.result
    let claim = step.claim
    let sent = false
    let created: Issue
    try {
      await readyFactoryLabel(deps, repo, token)
      // Label preparation can take most of the wait. Start the exclusion period at the
      // actual write and verify ownership again before sending anything to GitHub.
      const renewed = await locked(async (db, current) => {
        if (
          current?.id !== claim.id ||
          current.requestId ||
          current.responseLost ||
          current.claimedAt?.getTime() !== claim.claimedAt?.getTime()
        )
          return
        const [row] = await db
          .update(businessReview)
          .set({ claimedAt: now(deps) })
          .where(eq(businessReview.id, claim.id))
          .returning()
        return row
      })
      if (!renewed) continue
      claim = renewed
      sent = true
      created = await deps.issues.createIssue(repo, token, {
        title: claim.title!,
        body: `${plain(claim.note!, { full: true })}\n\n${marker(claim.submissionId!)}`,
        labels: [FACTORY_LABEL],
      })
    } catch (error) {
      const winner = await locked(async (db, current) => {
        if (current?.id !== claim.id) return
        if (current.requestId) return linked(db, current.requestId)
        if (current.claimedAt?.getTime() !== claim.claimedAt?.getTime()) return
        if (!sent || refusedByGithub(error))
          await db.delete(businessReview).where(eq(businessReview.id, claim.id))
        else
          await db
            .update(businessReview)
            // A slow request may already have used the original wait when the response
            // is lost. Give GitHub the full window to make that write visible.
            .set({ responseLost: true, claimedAt: now(deps) })
            .where(eq(businessReview.id, claim.id))
      })
      if (winner) return winner
      throw error
    }
    const result = await locked(async (db, current) => {
      if (current?.id !== claim.id) return
      if (current.requestId) return linked(db, current.requestId)
      if (current.claimedAt?.getTime() === claim.claimedAt?.getTime())
        return finish(db, claim, created)
    })
    if (result) return result
  }
}
