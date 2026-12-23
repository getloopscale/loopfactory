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

/** The reservation is already committed. Fence the write against takeover, even if token or label work was slow. */
async function open(deps: BusinessDeps, repo: string, claim: Review) {
  const reclaimed = claim.claimedAt!.getTime() !== claim.at.getTime()
  let attempted = false
  try {
    const { token } = await deps.github.installationToken(repo)
    await readyFactoryLabel(deps, repo, token)
    return await deps.db.transaction(async (tx) => {
      await lockLive(tx, claim.taskId)
      const history = await changes(tx, claim.taskId)
      if (!sameClaim(claim, history[0])) return
      // A previous issue could reopen while this holder obtained its token and prepared the label.
      const previous = history.slice(1)
      if (previous.length || reclaimed) {
        const listed = await inspect(deps, repo, history)
        if (reclaimed) {
          const recovered = await reconcile(tx, repo, history, listed, deps.botUserId)
          if (recovered) return recovered
        }
        const existing = await reuse(tx, repo, previous, listed)
        if (existing) {
          // Only a fresh reservation is known never to have reached GitHub. A reclaimed
          // submission may still appear in a later listing, even while we link an older issue.
          if (!reclaimed) await tx.delete(businessReview).where(eq(businessReview.id, claim.id))
          return existing
        }
      }
      attempted = true
      const issue = await deps.issues.createIssue(repo, token, {
        title: claim.title!,
        body: `${plain(claim.note!)}\n\n${marker(claim.submissionId!)}`,
        labels: [FACTORY_LABEL],
      })
      return record(tx, repo, claim, issue.number)
    })
  } catch (error) {
    // A failed read or preparation on a retry says nothing about the original write.
    if (!reclaimed && (!attempted || refusedByGithub(error))) {
      await deps.db.transaction(async (tx) => {
        await lockTask(tx, claim.taskId)
        await tx
          .delete(businessReview)
          .where(
            and(
              eq(businessReview.id, claim.id),
              eq(businessReview.claimedAt, claim.claimedAt!),
              isNull(businessReview.issueNumber),
            ),
          )
      })
    }
    throw error
  }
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
          const recovered = await reconcile(tx, repo, history, listed, deps.botUserId)
          if (recovered) return recovered
          const at = now(deps)
          if (at.getTime() - current.claimedAt!.getTime() < CLAIM_WAIT_MS || final)
            return reuse(tx, repo, history.slice(1), listed)
          // The old holder could have opened it and lost the response while we waited for this lock.
          const fresh = await inspect(deps, repo, history)
          const confirmed = await reconcile(tx, repo, history, fresh, deps.botUserId)
          if (confirmed) return confirmed
          const existing = await reuse(tx, repo, history.slice(1), fresh)
          if (existing) return existing
          const [claim] = await tx
            .update(businessReview)
            .set({ claimedAt: at })
            .where(eq(businessReview.id, current.id))
            .returning()
          return { claim }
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
          claimedAt: at,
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
