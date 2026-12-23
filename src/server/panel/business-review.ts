import { randomUUID } from 'node:crypto'

import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { RouteSubject } from 'loopzero/server/define'

import { shipmentOf } from '../../shared/business-board'
import type { Database } from '../db'
import { businessRequest, businessReview, stageEvent, task } from '../db/schema'
import { byFactory } from '../factory/issue-trust'
import { plain } from '../factory/public-text'
import type { ListedIssue } from '../github/issues'
import { ActionRefused } from './actions'
import {
  actorOf,
  CLAIM_WAIT_MS,
  CLOCK_SKEW_MS,
  refusedByGithub,
  requestDigest,
  taskFor,
  type BusinessDeps,
} from './business-board'
import { roleOf } from './policy'
import { enabledRepository, FACTORY_LABEL, readyFactoryLabel } from './work'

type Review = typeof businessReview.$inferSelect
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]
type Decision = { action: 'accept' } | { action: 'changes'; note: string }
const RETRY_READS = 5
const now = (deps: BusinessDeps) => deps.now?.() ?? new Date()
const uncertain = () =>
  new ActionRefused('cannot confirm the follow-up on GitHub, please check again')
const link = (repo: string, number: number) => ({
  number,
  url: `https://github.com/${repo}/issues/${number}`,
})
const marker = (id: string) => `<!-- aifactory:business-review:${id} -->`

/** Only the final, standalone footer is ours. In particular a regular board request can quote any marker. */
export function markedFollowUp(issues: ListedIssue[], id: string, bot: number | undefined) {
  if (bot === undefined) throw uncertain()
  const matches = issues.filter(
    (i) =>
      byFactory(i.authorId, bot) &&
      i.body
        .trimEnd()
        .replaceAll('\r\n', '\n')
        .endsWith('\n\n' + marker(id)),
  )
  // A generated body has exactly one raw marker because the note went through plain().
  if (matches.length > 1 || matches[0]?.body.split('<!-- aifactory:').length > 2) throw uncertain()
  return matches[0] as ListedIssue | undefined
}

/** Newest first. Even the oldest issue can be reopened after a replacement closes. */
function changes(db: Database, taskId: number) {
  return db
    .select()
    .from(businessReview)
    .where(and(eq(businessReview.taskId, taskId), eq(businessReview.action, 'changes')))
    .orderBy(desc(businessReview.id))
}

async function lockTask(tx: Tx, taskId: number) {
  const [row] = await tx.select().from(task).where(eq(task.id, taskId)).for('update')
  return row
}

async function lockLive(tx: Tx, taskId: number) {
  const row = await lockTask(tx, taskId)
  const [release] = await tx
    .select()
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'released')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  const shipment = shipmentOf(release?.detail as Record<string, unknown> | null)
  if (row?.stage !== 'released' || !shipment.shipped)
    throw new ActionRefused('this request is not live')
  return shipment.versions
}

/** The board request and the review link become visible together, whichever came first, GitHub or its webhook. */
async function record(tx: Tx, repo: string, claim: Review, number: number) {
  const issue = link(repo, number)
  const title = claim.title!
  const kind = 'feature'
  const [inserted] = await tx
    .insert(businessRequest)
    .values({
      submissionId: claim.submissionId!,
      repository: repo,
      issueNumber: number,
      url: issue.url,
      personId: claim.personId,
      title,
      kind,
      createdAt: claim.at,
      claimedAt: claim.claimedAt!,
      digest: requestDigest({ repository: repo, kind, title, description: claim.note! }),
    })
    .onConflictDoNothing()
    .returning()
  if (!inserted) throw uncertain()
  await tx
    .update(businessReview)
    .set({ issueNumber: number })
    .where(eq(businessReview.id, claim.id))
  return issue
}

const sameClaim = (a: Review | undefined, b: Review | undefined) =>
  a?.id === b?.id &&
  a?.issueNumber === b?.issueNumber &&
  a?.linkedIssueNumber === b?.linkedIssueNumber &&
  a?.claimedAt?.getTime() === b?.claimedAt?.getTime()

async function inspect(deps: BusinessDeps, repo: string, history: Review[]) {
  const { token } = await deps.github.installationToken(repo)
  const from = new Date(Math.min(...history.map((r) => r.at.getTime())) - CLOCK_SKEW_MS)
  return deps.listIssuesSince(repo, from, token)
}

/** Return the newest open issue. A missing issue cannot establish that all previous ones closed. */
async function reuse(tx: Tx, repo: string, history: Review[], issues: ListedIssue[]) {
  const states = new Map(issues.map((i) => [i.number, i]))
  let missing = false
  for (const review of history) {
    if (review.issueNumber === null) continue
    const issue = states.get(review.issueNumber)
    if (!issue) {
      missing = true
      continue
    }
    if (issue.state === 'closed') continue
    const newest = history[0]
    if ((newest.linkedIssueNumber ?? newest.issueNumber) !== issue.number) {
      await tx
        .update(businessReview)
        .set({ linkedIssueNumber: issue.number })
        .where(eq(businessReview.id, newest.id))
    }
    return link(repo, issue.number)
  }
  if (missing) throw uncertain()
}

/** A missing marker is not proof of absence. A GitHub edit may have removed it. */
async function reconcile(
  tx: Tx,
  repo: string,
  history: Review[],
  listed: ListedIssue[],
  bot: number | undefined,
) {
  const [claim] = history
  // Only the pending submission's own time window is relevant to its marker and uncertain writes.
  const issues = listed.filter((i) => i.createdAt.getTime() >= claim.at.getTime() - CLOCK_SKEW_MS)
  const found = markedFollowUp(issues, claim.submissionId!, bot)
  const known = new Set(
    (
      await tx
        .select({ number: businessRequest.issueNumber })
        .from(businessRequest)
        .where(sql`lower(${businessRequest.repository}) = lower(${repo})`)
    ).map((r) => r.number),
  )
  if (found) {
    if (known.has(found.number)) throw uncertain()
    const recorded = await record(tx, repo, claim, found.number)
    if (found.state !== 'closed') return recorded
    const confirmed = [{ ...claim, issueNumber: found.number }, ...history.slice(1)]
    return (await reuse(tx, repo, confirmed, listed)) ?? recorded
  }
  const until = claim.claimedAt!.getTime() + CLAIM_WAIT_MS + CLOCK_SKEW_MS
  if (
    issues.some(
      (i) => byFactory(i.authorId, bot) && i.createdAt.getTime() <= until && !known.has(i.number),
    )
  )
    throw uncertain()
}

/** Give back only an unsent reservation or a write that GitHub explicitly refused. */
async function releaseClaim(deps: BusinessDeps, claim: Review) {
  await deps.db.transaction(async (tx) => {
    await lockTask(tx, claim.taskId)
    await tx
      .delete(businessReview)
      .where(
        and(
          eq(businessReview.id, claim.id),
          claim.claimedAt === null
            ? isNull(businessReview.claimedAt)
            : eq(businessReview.claimedAt, claim.claimedAt),
          isNull(businessReview.issueNumber),
        ),
      )
  })
}

/** Preparation may be taken over. Commit the sole permission to send before the POST, so even a
 * crash or a lost response leaves a claim that retries can only reconcile. */
async function open(deps: BusinessDeps, repo: string, reservation: Review) {
  let token: string
  try {
    token = (await deps.github.installationToken(repo)).token
    await readyFactoryLabel(deps, repo, token)
  } catch (error) {
    await releaseClaim(deps, reservation)
    throw error
  }

  const prepared = await deps.db.transaction(async (tx) => {
    await lockLive(tx, reservation.taskId)
    const history = await changes(tx, reservation.taskId)
    if (!sameClaim(reservation, history[0]) || history[0].claimedAt !== null) return
    // A previous issue could reopen while this holder prepared the label.
    const previous = history.slice(1)
    if (previous.length) {
      const existing = await reuse(tx, repo, previous, await inspect(deps, repo, previous))
      if (existing) {
        await tx.delete(businessReview).where(eq(businessReview.id, reservation.id))
        return existing
      }
    }
    const [claim] = await tx
      .update(businessReview)
      .set({ claimedAt: now(deps) })
      .where(eq(businessReview.id, reservation.id))
      .returning()
    return { claim }
  })
  if (!prepared || !('claim' in prepared)) return prepared
  const { claim } = prepared
  let issue: { number: number }
  try {
    issue = await deps.issues.createIssue(repo, token, {
      title: claim.title!,
      body: `${plain(claim.note!)}\n\n${marker(claim.submissionId!)}`,
      labels: [FACTORY_LABEL],
    })
  } catch (error) {
    if (refusedByGithub(error)) await releaseClaim(deps, claim)
    throw error
  }
  return deps.db.transaction(async (tx) => {
    await lockTask(tx, claim.taskId)
    // A concurrent reader can already have settled this submission. A delayed POST
    // response must finish its own submission, never start a new one.
    const [current] = await tx.select().from(businessReview).where(eq(businessReview.id, claim.id))
    if (current?.issueNumber === issue.number)
      return link(repo, current.linkedIssueNumber ?? issue.number)
    if (!sameClaim(claim, current)) throw uncertain()
    return record(tx, repo, claim, issue.number)
  })
}

export async function reviewRequest(
  deps: BusinessDeps,
  subject: RouteSubject | null | undefined,
  taskId: number,
  input: Decision,
) {
  const role = roleOf(subject)
  if (!role || role === 'viewer') throw new ActionRefused('cannot review this request')
  const row = await taskFor(deps.db, subject, taskId)
  const actor = actorOf(subject)
  if (input.action === 'accept') {
    return deps.db.transaction(async (tx) => {
      await lockLive(tx, taskId)
      const [last] = await tx
        .select()
        .from(businessReview)
        .where(eq(businessReview.taskId, taskId))
        .orderBy(desc(businessReview.id))
        .limit(1)
      if (last?.action === 'changes' && last.issueNumber === null) throw uncertain()
      if (last?.action === 'accept') return { actor: last.actor, at: last.at }
      const at = now(deps)
      await tx.insert(businessReview).values({ taskId, actor, at, action: 'accept' })
      return { actor, at }
    })
  }
  if (row.source !== 'github') throw new ActionRefused('only a GitHub issue can have a follow-up')
  const note = input.note.trim()
  if (!note || note.length > 2000)
    throw new ActionRefused('describe the changes in 1 to 2000 characters')
  const { fullName: repo } = await enabledRepository(deps, row.repository)

  // Never reuse a negative read across a lease change. On the last pass read under the lock so even a
  // takeover between the final read and lock cannot hide an issue whose creation response was lost.
  for (let pass = 0; pass <= RETRY_READS; pass++) {
    const final = pass === RETRY_READS
    const seen = await changes(deps.db, taskId)
    const issues = seen.length && !final ? await inspect(deps, repo, seen) : undefined
    const result = await deps.db.transaction(async (tx) => {
      const versions = await lockLive(tx, taskId)
      const history = await changes(tx, taskId)
      const [current] = history
      if (!final && !sameClaim(seen[0], current)) return
      if (current) {
        const listed = issues ?? (await inspect(deps, repo, history))
        if (current.issueNumber !== null) {
          const existing = await reuse(tx, repo, history, listed)
          if (existing) return existing
        } else {
          if (current.claimedAt !== null) {
            const recovered = await reconcile(tx, repo, history, listed, deps.botUserId)
            if (recovered) return recovered
          }
          // Listings may omit an issue indefinitely. Age only permits takeover before a write.
          if (
            current.claimedAt !== null ||
            final ||
            now(deps).getTime() - current.at.getTime() < CLAIM_WAIT_MS
          )
            return reuse(tx, repo, history.slice(1), listed)
          return { claim: current }
        }
      }
      if (final) return
      const [original] = await tx
        .select()
        .from(businessRequest)
        .where(
          and(
            sql`lower(${businessRequest.repository}) = lower(${repo})`,
            eq(businessRequest.issueNumber, row.issueNumber),
          ),
        )
      const at = now(deps)
      const [claim] = await tx
        .insert(businessReview)
        .values({
          taskId,
          actor,
          at,
          action: 'changes',
          note,
          submissionId: randomUUID(),
          title: `Changes to #${row.issueNumber} (${versions.join(', ')})`,
          personId: original?.personId ?? null,
        })
        .returning()
      return { claim }
    })
    if (result) {
      if (!('claim' in result)) return result
      const created = await open(deps, repo, result.claim)
      if (created) return created
    }
    if (!final) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw uncertain()
}
