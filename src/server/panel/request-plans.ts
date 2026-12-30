import { and, eq, inArray, sql } from 'drizzle-orm'
import type { RouteSubject } from 'loopzero/server/define'
import type { Database } from '../db'
import { businessRequest, plan, planItem, task, stageEvent } from '../db/schema'
import {
  shipmentOf,
  notReviewedDays,
  stalled,
  type BusinessCard,
  type BusinessColumn,
} from '../../shared/business-board'
import { isFactoryRepository } from '../evals/cases'
import { roleOf } from './policy'
import { ActionRefused } from './actions'
import { getPlan } from './work'

type RequestRow = typeof businessRequest.$inferSelect
type Subject = RouteSubject | null | undefined

export function canOpenPlan(subject: Subject, r: RequestRow) {
  const role = roleOf(subject)
  return (
    role === 'owner' ||
    ((role === 'requester' || role === 'pm') && subject?.id === 'person:' + r.personId)
  )
}

export async function requestPlan(db: Database, subject: Subject, id: number) {
  const [row] = await db.select().from(businessRequest).where(eq(businessRequest.planId, id))
  if (!row || !canOpenPlan(subject, row)) throw new ActionRefused('There is no such request')
  const current = await getPlan(db, id)
  if (!current) throw new ActionRefused('There is no such request')
  const [p] = await db.select({ confirmedAt: plan.confirmedAt }).from(plan).where(eq(plan.id, id))
  const { costUsd, ...details } = current
  return {
    ...details,
    confirmed: !!p.confirmedAt,
    ...(roleOf(subject) === 'requester' ? {} : { costUsd }),
  }
}

export async function requestPlans(db: Database, requests: RequestRow[]) {
  const byPlan = new Map(
    requests.flatMap((r) => (r.planId === null ? [] : [[r.planId, r] as const])),
  )
  const ids = [...byPlan.keys()]
  if (!ids.length) return []
  const plans = await db
    .select({
      id: plan.id,
      status: plan.status,
      confirmedAt: plan.confirmedAt,
      updatedAt: plan.updatedAt,
      costUsd: plan.costUsd,
    })
    .from(plan)
    .where(inArray(plan.id, ids))
  const items = await db
    .select({ planId: planItem.planId, title: planItem.title, issueNumber: planItem.issueNumber })
    .from(planItem)
    .where(
      and(
        inArray(planItem.planId, ids),
        sql`(${planItem.selected} or ${planItem.issueNumber} is not null)`,
      ),
    )
    .orderBy(planItem.position, planItem.id)
  const groups = new Map(
    plans.map((p) => [p.id, { p, r: byPlan.get(p.id)!, items: [] as typeof items }]),
  )
  for (const item of items) groups.get(item.planId)?.items.push(item)
  return [...groups.values()]
}

type Group = Awaited<ReturnType<typeof requestPlans>>[number]

/** Count the confirmed selection even when some issues have not yet been filed or taken. */
export function planCard(
  { p, r, items }: Group,
  children: (BusinessCard | undefined)[],
  subject: Subject,
  now: number,
): BusinessCard {
  const canOpen = canOpenPlan(subject, r)
  const filed = items.filter((i) => i.issueNumber !== null).length
  const live = children.filter((c) => c?.column === 'to_accept' || c?.column === 'accepted').length
  const confirmed = !!p.confirmedAt
  const steps = items.map((i, index) => ({
    title: i.title,
    issueNumber: i.issueNumber,
    column: children[index]?.column ?? ('queued' as const),
  }))
  const waiting = children.find((c) => c?.question)
  const retry = children.find((c) => c?.unpostedAnswer)
  const order: BusinessColumn[] = [
    'needs_answer',
    'with_engineering',
    'being_built',
    'queued',
    'ready',
    'cancelled',
  ]
  const column: BusinessColumn =
    p.status === 'failed'
      ? 'with_engineering'
      : p.status === 'planning'
        ? 'queued'
        : !confirmed || filed < items.length
          ? 'needs_answer'
          : live === items.length && live > 0
            ? children[0]?.review?.kind === 'accepted'
              ? 'accepted'
              : 'to_accept'
            : (order.find((col) => steps.some((s) => s.column === col)) ?? 'queued')
  const delivered = column === 'to_accept' || column === 'accepted'
  const anchor = delivered ? children[0] : waiting
  const since = delivered
    ? new Date(Math.max(...children.map((c) => Date.parse(c!.since)))).toISOString()
    : (children.find((c) => c?.column === column)?.since ?? p.updatedAt.toISOString())
  return {
    plan: {
      id: p.id,
      status: p.status,
      confirmed,
      total: items.length,
      filed,
      live,
      canOpen,
      // The plan's one review is its first step's: once accepted, every step of it is.
      steps: (canOpen ? steps : steps.filter((s) => s.issueNumber !== null)).map((s) =>
        column === 'accepted' && s.column === 'to_accept' ? { ...s, column } : s,
      ),
    },
    taskId: anchor?.taskId ?? null,
    repository: r.repository,
    issueNumber: null,
    // Legacy plans used the private goal as their title.
    title: !canOpen && r.submissionId.startsWith('plan:') ? '#' + p.id : r.title,
    opening: null,
    claim: null,
    url: '',
    column,
    since,
    stalled: stalled(column, since, now),
    notReviewedDays: notReviewedDays(column, since, now),
    queuePosition: null,
    question: waiting?.question ?? null,
    unpostedAnswer: retry?.unpostedAnswer ?? null,
    review: delivered ? anchor?.review : undefined,
    canAskForChanges: column === 'to_accept' && anchor?.canAskForChanges,
    versions: [...new Set(children.flatMap((c) => c?.versions ?? []))],
    inProduction: delivered && isFactoryRepository(r.repository),
    releaseCheck: null,
    mayTakeMoreRounds: false,
    priority: null,
    mine: subject?.id === 'person:' + r.personId,
  }
}

/** The first retained task holds the single review. Check the current shipment of every sibling under the review lock. */
export async function requireWholePlan(db: Database, original: typeof task.$inferSelect) {
  const [group] = await db
    .select({ id: plan.id, confirmed: plan.confirmedAt })
    .from(planItem)
    .innerJoin(plan, eq(planItem.planId, plan.id))
    .where(
      and(
        eq(planItem.issueNumber, original.issueNumber),
        sql`lower(${plan.repository})=lower(${original.repository})`,
      ),
    )
  if (!group) return null
  const siblings = await db
    .select({
      id: task.id,
      stage: task.stage,
      detail: sql<
        Record<string, unknown>
      >`(select ${stageEvent.detail} from ${stageEvent} where ${stageEvent.taskId}=${task.id} and ${stageEvent.stage}='released' order by ${stageEvent.id} desc limit 1)`,
    })
    .from(planItem)
    .leftJoin(
      task,
      and(
        eq(task.issueNumber, planItem.issueNumber),
        sql`lower(${task.repository})=lower(${original.repository})`,
        eq(task.source, 'github'),
      ),
    )
    .where(
      and(
        eq(planItem.planId, group.id),
        sql`(${planItem.selected} or ${planItem.issueNumber} is not null)`,
      ),
    )
    .orderBy(planItem.position, planItem.id)
  if (
    !group.confirmed ||
    siblings[0]?.id !== original.id ||
    siblings.some((s) => s.stage !== 'released' || !shipmentOf(s.detail).shipped)
  )
    throw new ActionRefused('Only a whole live request can be reviewed')
  return group.id
}
