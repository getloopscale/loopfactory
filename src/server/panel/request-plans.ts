import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { RouteSubject } from 'loopzero/server/define'
import type { Database } from '../db'
import { businessRequest, plan, planItem, stageEvent, task } from '../db/schema'
import { byFactory } from '../factory/issue-trust'
import { outcome } from '../factory/transitions'
import { allSelectedFiled, shipmentOf } from '../../shared/business-board'
import type { ReadinessJudge } from '../scheduler/judge'
import { parseReadiness, readinessMessage } from '../scheduler/readiness'
import { answerWithin, JUDGE_TIMEOUT_MS } from '../scheduler/schedule'
import { ActionRefused } from './actions'
import {
  actorOf,
  CLAIM_WAIT_MS,
  createRequest,
  personOf,
  recordedRequestIssues,
  refusedByGithub,
  requestDigest,
  requestMarked,
  requestMarker,
  requestProblem,
  type BusinessDeps,
  type NewRequest,
} from './business-board'
import { roleOf } from './policy'
import {
  createPlanIssuesLocked,
  enabledRepository,
  getPlan,
  savePlanItemsLocked,
  startPlanItem,
  withPlanLock,
  type PlanItemEdit,
  type WorkDeps,
} from './work'

type Subject = RouteSubject | null | undefined

/** Assess before the first GitHub write. A retry follows the path already claimed. */
export async function submitRequest(
  deps: BusinessDeps,
  enqueue: WorkDeps['inTransaction'],
  judge: ReadinessJudge,
  subject: Subject,
  input: NewRequest,
) {
  const role = roleOf(subject)
  if (!role || role === 'viewer') throw new ActionRefused('You cannot submit requests')
  const problem = requestProblem(input)
  if (problem) throw new ActionRefused(problem)
  const { fullName: repository } = await enabledRepository(deps, input.repository)
  const digest = requestDigest({ ...input, repository })
  const personId = personOf(subject)
  const submissionId = input.submissionId
  const [existing] = await deps.db
    .select()
    .from(businessRequest)
    .where(eq(businessRequest.submissionId, submissionId))
  if (existing) {
    if (existing.personId !== personId || existing.digest !== digest)
      throw new ActionRefused('This submission is already in use')
    if (existing.planId) return { planId: existing.planId }
    return createRequest(deps, subject, input)
  }
  const title = input.title.trim()
  const body = input.description.trim()
  const createdAt = deps.now?.() ?? new Date()
  if (!input.large) {
    const answer = await answerWithin(
      judge,
      readinessMessage({ repository, title, body }),
      JUDGE_TIMEOUT_MS,
    )
    if ('error' in answer || parseReadiness(answer.response).reason !== 'several_changes')
      return createRequest(deps, subject, input)
  }
  return enqueue(async (tx, queue) => {
    const [claim] = await tx
      .insert(businessRequest)
      .values({ repository, kind: input.kind, personId, submissionId, digest, title, createdAt })
      .onConflictDoNothing()
      .returning()
    if (!claim) {
      const [prior] = await tx
        .select()
        .from(businessRequest)
        .where(eq(businessRequest.submissionId, submissionId))
      if (prior?.planId && prior.personId === personId && prior.digest === digest)
        return { planId: prior.planId }
      throw new ActionRefused('This submission is already in use')
    }
    const [row] = await tx
      .insert(plan)
      .values({ repository, goal: title + '\n\n' + body, createdAt })
      .returning()
    await tx.update(businessRequest).set({ planId: row.id }).where(eq(businessRequest.id, claim.id))
    await queue(row.id)
    return { planId: row.id }
  })
}

export type PlanAction =
  | { kind: 'confirm'; items: Required<PlanItemEdit>[] }
  | { kind: 'start'; itemId: number }
  | { kind: 'accept' }

// Filing stops at the first failure, so only one step can have an outstanding POST.
// A missing marker alone is not proof of absence: the issue may have been edited.
async function reconcileFiling(
  db: Database,
  board: BusinessDeps,
  request: typeof businessRequest.$inferSelect,
  filingId: string,
) {
  const uncertain = () => new ActionRefused('Could not confirm the previous issue creation')
  if (board.botUserId === undefined) throw uncertain()
  const { repository, claimedAt } = request
  const { token } = await board.github.installationToken(repository)
  const skew = 5 * 60_000
  const from = new Date(claimedAt.getTime() - skew)
  const until = new Date(claimedAt.getTime() + CLAIM_WAIT_MS + skew)
  const readAt = board.now?.() ?? new Date()
  const issues = await board.listIssuesSince(repository, from, token)
  const ours = issues.filter((i) => byFactory(i.authorId, board.botUserId))
  const matches = ours.filter((i) => requestMarked(i.body, filingId))
  if (matches.length > 1) throw uncertain()
  const recorded = await recordedRequestIssues(db, repository)
  if (matches.length === 1) {
    if (recorded.has(matches[0].number)) throw uncertain()
    return matches[0].number
  }

  // Wait out any in-flight write before trusting an empty listing.
  if (readAt.getTime() - claimedAt.getTime() < CLAIM_WAIT_MS)
    throw new ActionRefused('The previous issue creation is still pending. Try again later.')
  if (
    issues.some(
      (i) =>
        !recorded.has(i.number) &&
        (!i.createdAt.getTime() || (i.createdAt >= from && i.createdAt <= until)) &&
        (i.authorId === undefined || byFactory(i.authorId, board.botUserId)),
    )
  )
    throw uncertain()
  return undefined
}

export class PlanStartForbidden extends ActionRefused {}

export async function actOnPlan(
  work: WorkDeps,
  board: BusinessDeps,
  subject: Subject,
  id: number,
  action: PlanAction,
) {
  const role = roleOf(subject)
  if (!role || role === 'viewer') throw new ActionRefused('There is no such request')
  async function authorizedRequest(db: Database) {
    const [request] = await db.select().from(businessRequest).where(eq(businessRequest.planId, id))
    if (!request || (role === 'requester' && request.personId !== personOf(subject)))
      throw new ActionRefused('There is no such request')
    if (request.personId === null && role !== 'owner') {
      if (action.kind === 'confirm') throw new ActionRefused('Only the owner can confirm this plan')
      if (action.kind === 'start')
        throw new PlanStartForbidden('Only the owner can start this step')
    }
    return request
  }

  // An unauthorized caller is refused without waiting for the lock. Recheck under the lock for a fresh claim.
  await authorizedRequest(work.db)
  return withPlanLock(id, apply)

  async function apply(db: Database) {
    const deps = { ...work, db }
    const request = await authorizedRequest(db)
    if (action.kind === 'accept') return acceptPlan(deps.db, id, actorOf(subject))
    if (action.kind === 'start') {
      await startPlanItem(deps, id, action.itemId)
      return { ok: true }
    }
    const current = await getPlan(deps.db, id)
    if (current?.status !== 'ready' && current?.status !== 'created')
      throw new ActionRefused('The proposal is not ready')
    // A retry can still carry the steps filed before a partial failure.
    const issued = current.items.filter((i) => i.issueNumber !== null)
    const edits = action.items.filter((i) => !issued.some((done) => done.id === i.id))
    const ids = new Set(action.items.map((i) => i.id))
    if (
      ids.size !== action.items.length ||
      action.items.some((i) => !current.items.some((p) => p.id === i.id))
    )
      throw new ActionRefused('Invalid proposal steps')
    if (edits.some((i) => !i.body.trim())) throw new ActionRefused('Select at least one valid step')
    if (!edits.some((i) => i.selected)) {
      if (allSelectedFiled(current.items)) {
        if (current.status === 'ready') await createPlanIssuesLocked(deps, id, { start: true })
        return { ok: true }
      }
      if (!issued.some((i) => i.selected)) throw new ActionRefused('Select at least one valid step')
    }
    const original = await db.select().from(planItem).where(eq(planItem.planId, id))
    const recovered = new Set<number>()
    for (const row of original) {
      if (!row.filingId || row.issueNumber !== null) continue
      const number = await reconcileFiling(db, board, request, row.filingId)
      if (number === undefined) {
        await db.update(planItem).set({ filingId: null }).where(eq(planItem.id, row.id))
        continue
      }
      const edit = action.items.find((i) => i.id === row.id)
      if (!edit?.selected || edit.title !== row.title || edit.body !== row.body)
        throw new ActionRefused('Retry the outstanding step before changing it')
      // Persist the match before a reordered step can start another filing.
      await db
        .update(planItem)
        .set({
          issueNumber: number,
          issueUrl: `https://github.com/${current.repository}/issues/${number}`,
          started: true,
        })
        .where(eq(planItem.id, row.id))
      recovered.add(row.id)
    }
    await savePlanItemsLocked(db, id, edits)
    if (current.status === 'created' && !edits.some((i) => i.selected && !recovered.has(i.id)))
      return { ok: true }
    const result = await createPlanIssuesLocked(deps, id, {
      start: true,
      file: async (item, create) => {
        const filingId = randomUUID()
        const marker = requestMarker(filingId)
        await db.transaction(async (tx) => {
          await tx
            .update(businessRequest)
            .set({ claimedAt: board.now?.() ?? new Date() })
            .where(eq(businessRequest.id, request.id))
          await tx.update(planItem).set({ filingId }).where(eq(planItem.id, item.id))
        })
        try {
          return await create('\n\n' + marker)
        } catch (error) {
          if (refusedByGithub(error))
            await deps.db.update(planItem).set({ filingId: null }).where(eq(planItem.id, item.id))
          throw error
        }
      },
    })
    if (result.failure !== null)
      throw new ActionRefused(
        'Some steps could not be confirmed. Check the remaining steps and try again.',
      )
    return { ok: true }
  }
}

async function acceptPlan(db: Database, id: number, actor: string) {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(plan).where(eq(plan.id, id)).for('update')
    const items = await tx.select().from(planItem).where(eq(planItem.planId, id))
    const steps = items.filter((i) => i.selected || i.issueNumber !== null)
    const refuse = () => new ActionRefused('Only live requests can be accepted')
    if (p.status !== 'created' || !steps.length) throw refuse()
    for (const step of steps) {
      if (step.issueNumber === null) throw refuse()
      const [t] = await tx
        .select()
        .from(task)
        .where(
          and(
            eq(task.source, 'github'),
            sql`lower(${task.repository})=lower(${p.repository})`,
            eq(task.issueNumber, step.issueNumber),
          ),
        )
        .for('update')
      if (!t || outcome(t, 'review_live').kind !== 'action') throw refuse()
      const [release] = await tx
        .select()
        .from(stageEvent)
        .where(and(eq(stageEvent.taskId, t.id), eq(stageEvent.stage, 'released')))
        .orderBy(sql`${stageEvent.id} desc`)
        .limit(1)
      if (!shipmentOf(release?.detail as Record<string, unknown>).shipped) throw refuse()
    }
    const at = p.acceptedAt ?? new Date()
    if (!p.acceptedAt)
      await tx.update(plan).set({ acceptedAt: at, acceptedBy: actor }).where(eq(plan.id, id))
    return { kind: 'accepted', actor: p.acceptedBy ?? actor, at: at.toISOString() }
  })
}
