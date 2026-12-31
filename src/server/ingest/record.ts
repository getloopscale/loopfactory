import type { Rules } from '../../shared/repository-configuration'
import { activeConfiguration } from '../factory/role-instructions'
import { z } from 'zod'
import { appBotUserId, byFactory } from '../factory/issue-trust'
import { linkedElsewhere, requestMarked } from '../factory/request-marker'
import { and, eq, sql, isNull, isNotNull } from 'drizzle-orm'

import type { Database } from '../db'
import {
  businessRequest,
  planItem,
  externalReview,
  ingress,
  repository,
  stageEvent,
  task,
} from '../db/schema'
import { validBranch } from '../factory/repo-config'
import { RateLimited } from '../github/rate-limit'

import { askedOf, staleReason, stillSays, type IssueReader } from './current-issue'
import { repositoryOf, decideIngress, type IngressDecision, type RoutedIntent } from './decide'
import { actOnWriting, type Reactions, type WrittenResult } from './pull-request'
import { startOverOnLabel } from './restart'
import { withdrawTask } from './withdraw'

export type Delivery = {
  /** The `X-GitHub-Delivery` header. */
  deliveryId: string
  /** The `X-GitHub-Event` header. */
  event: string
  payload: unknown
}

export type RecordResult =
  | { status: 'duplicate' }
  | { status: 'ignored'; code: string; reason: string }
  /** Understood and stored: no task and no job, but an issue that was closed or lost the label cancels its task. */
  | {
      status: 'routed'
      code: string
      reason: string
      intent: RoutedIntent
      /** What was done for something written on a pull request. */
      written?: WrittenResult
    }
  | { status: 'task_created'; taskId: number }
  | { status: 'task_exists'; taskId: number }
  | { status: 'task_restarted'; taskId: number }

/**
 * An issue asking for work in a repository the owner has not enabled is recorded and ignored. The
 * App is installed on every repository of the account, so the label alone is not permission.
 */
async function withRepositoryPermission(
  tx: Database,
  decision: IngressDecision,
): Promise<IngressDecision> {
  if (!decision.accept) return decision
  const [allowed] = await tx
    .select({ id: repository.id })
    .from(repository)
    .where(
      and(
        sql`lower(${repository.fullName}) = lower(${decision.repository})`,
        eq(repository.enabled, true),
      ),
    )
  if (allowed) return decision
  return {
    accept: false,
    code: 'repository_disabled',
    reason: `${decision.repository} is not enabled for the factory: enable it in the panel`,
    repository: decision.repository,
  }
}

/** What `ingress.outcome` says of a decision before any task is looked for. */
function outcomeOf(decision: IngressDecision) {
  if (decision.accept) return 'task_created'
  return 'intent' in decision ? 'routed' : 'ignored'
}

/**
 * Records one delivery and, when it asks for work, the task. Both writes are one transaction, so
 * a delivery is never recorded without the task it created. A delivery ID already on file is a
 * redelivery and changes nothing. A second delivery for an issue that already has a task is
 * recorded and points at the existing one. A routed delivery is recorded with its own code: it creates
 * no task and `onTaskCreated` never runs for it. One that says the issue was closed or lost the label
 * cancels its task in the same transaction (`withdrawTask`). With `readIssue`, a delivery that takes an issue or
 * cancels its task is checked against the issue as it is now first: one the issue no longer says (it came out of
 * order, or was replayed hours later) changes no task, and a read that fails rolls the delivery back.
 */
export async function recordDelivery(
  db: Database,
  delivery: Delivery,
  /**
   * Runs inside the transaction once a task exists or starts over, so whatever it writes commits or rolls
   * back with it. `restartedBy` names the delivery that started an existing task over.
   */
  onTaskCreated?: (taskId: number, restartedBy?: string) => Promise<unknown>,
  /**
   * What is done for what is written on a pull request: send a task back with a note in the transaction, as the
   * panel's request for changes does, or file a follow-up. Without it, it is only recorded.
   */
  reactions?: {
    sendBack: (tx: Database, taskId: number, note: string) => Promise<unknown>
    followUp: Reactions['followUp']
  },
  /** Runs inside the transaction for a pull request the factory did not open that is claimed for review. */
  onReviewDue?: (reviewId: number) => Promise<unknown>,
  /** Reads the issue as it is now. Without it, a delivery is applied from its payload alone. */
  readIssue?: IssueReader,
): Promise<RecordResult> {
  try {
    return await applyDelivery(db, delivery, onTaskCreated, reactions, onReviewDue, readIssue)
  } catch (error) {
    if (!(error instanceof RateLimited)) throw error
    // A spent budget loses no delivery and fails no webhook (#1926): it is recorded as deferred, and a later pass
    // (`replayDeferred`) applies it again once GitHub can be asked.
    const reason = `GitHub's rate limit is spent until ${error.resetAt.toISOString()}: the delivery is applied again by a later pass`
    const [row] = await db
      .insert(ingress)
      .values({
        deliveryId: delivery.deliveryId,
        event: delivery.event,
        repository: repositoryOf(delivery.payload) ?? null,
        payload: delivery.payload,
        outcome: 'ignored',
        code: DEFERRED_READ,
        reason,
      })
      // A deferred delivery that a later pass found refused again stays deferred, with the new reset.
      .onConflictDoUpdate({
        target: ingress.deliveryId,
        set: { reason },
        setWhere: eq(ingress.code, DEFERRED_READ),
      })
      .returning({ id: ingress.id })
    console.warn(
      JSON.stringify({ event: 'delivery_deferred', deliveryId: delivery.deliveryId, reason }),
    )
    if (!row) return { status: 'duplicate' }
    return { status: 'ignored', code: DEFERRED_READ, reason }
  }
}

/** The code of a delivery recorded while GitHub's rate limit was spent: `replayDeferred` applies it again. */
export const DEFERRED_READ = 'issue_read_deferred'

async function applyDelivery(
  db: Database,
  delivery: Delivery,
  onTaskCreated: Parameters<typeof recordDelivery>[2],
  reactions: Parameters<typeof recordDelivery>[3],
  onReviewDue: Parameters<typeof recordDelivery>[4],
  readIssue: IssueReader | undefined,
): Promise<RecordResult> {
  return db.transaction(async (tx) => {
    const name = repositoryOf(delivery.payload)
    const rules: Rules = name ? await activeConfiguration(tx, name, 'triggers') : {}
    const asked = decideIngress(delivery.event, delivery.payload, rules)
    const extra = rules.issue_labeled?.label
    const decision = await withRepositoryPermission(tx, asked)
    const [row] = await tx
      .insert(ingress)
      .values({
        deliveryId: delivery.deliveryId,
        event: delivery.event,
        repository: decision.repository,
        payload: delivery.payload,
        outcome: outcomeOf(decision),
        code: decision.code,
        reason: decision.reason,
      })
      // A delivery recorded as deferred is applied again; any other one already on file is a redelivery.
      .onConflictDoUpdate({
        target: ingress.deliveryId,
        set: {
          repository: decision.repository,
          outcome: outcomeOf(decision),
          code: decision.code,
          reason: decision.reason,
        },
        setWhere: eq(ingress.code, DEFERRED_READ),
      })
      .returning({ id: ingress.id })

    if (!row) return { status: 'duplicate' }
    const about = readIssue && askedOf(decision)
    /** Whether the issue still says what the delivery said; when not, the delivery's reason says why nothing changed. */
    const confirmed = async (): Promise<boolean> => {
      if (!about) return true
      const now = await readIssue(about.repository, about.issueNumber)
      if (stillSays(about.asked, now, extra)) return true
      const reason = staleReason(about.asked, about.issueNumber, now, extra)
      await tx.update(ingress).set({ reason }).where(eq(ingress.id, row.id))
      console.log(
        JSON.stringify({ event: 'delivery_stale', deliveryId: delivery.deliveryId, reason }),
      )
      return false
    }
    if ('intent' in decision) {
      const { code, reason, intent } = decision
      await withdrawTask(tx, intent, confirmed)
      if (onReviewDue) {
        const review = await claimExternalReview(tx, intent)
        if (review !== undefined) await onReviewDue(review)
      }
      const written = reactions
        ? await actOnWriting(tx, intent, {
            sendBack: (taskId, note) => reactions.sendBack(tx, taskId, note),
            followUp: reactions.followUp,
          })
        : undefined
      return { status: 'routed', code, reason, intent, ...(written ? { written } : {}) }
    }
    if (!decision.accept) return { status: 'ignored', code: decision.code, reason: decision.reason }
    if (!(await confirmed())) {
      const [stale] = await tx
        .update(ingress)
        .set({ outcome: 'ignored', code: ISSUE_CHANGED })
        .where(eq(ingress.id, row.id))
        .returning({ reason: ingress.reason })
      return { status: 'ignored', code: ISSUE_CHANGED, reason: stale.reason }
    }

    // Commit an identified step with its task even if the issue POST never returns.
    await linkDeliveredStep(tx, delivery.payload, decision.repository, decision.issueNumber)
    const [created] = await tx
      .insert(task)
      .values({
        ingressId: row.id,
        repository: decision.repository,
        issueNumber: decision.issueNumber,
        issueTitle: decision.issueTitle,
        issueTextHash: decision.issueTextHash,
      })
      .onConflictDoNothing({ target: [task.repository, task.issueNumber] })
      .returning({ id: task.id })
    if (created) {
      await tx.insert(stageEvent).values({ taskId: created.id, stage: 'intake' })
      await onTaskCreated?.(created.id)
      return { status: 'task_created', taskId: created.id }
    }

    const [existing] = await tx
      .select({ id: task.id })
      .from(task)
      .where(
        and(eq(task.repository, decision.repository), eq(task.issueNumber, decision.issueNumber)),
      )
    await tx.update(ingress).set({ outcome: 'task_exists' }).where(eq(ingress.id, row.id))
    if (await startOverOnLabel(tx, existing.id, decision.actorLogin)) {
      // Labelled again by someone who may label: the text as it is now is what the task works on.
      await tx
        .update(task)
        .set({ issueTextHash: decision.issueTextHash })
        .where(eq(task.id, existing.id))
      await onTaskCreated?.(existing.id, delivery.deliveryId)
      return { status: 'task_restarted', taskId: existing.id }
    }
    return { status: 'task_exists', taskId: existing.id }
  })
}

/** The code of a delivery that would take an issue the issue no longer asks for: closed since, or without the label. */
export const ISSUE_CHANGED = 'issue_changed'

type ToReview = Extract<RoutedIntent, { kind: 'pull_request_to_review' }>

/**
 * What GitHub says of an author who can write to the repository. Anyone else (`NONE`, a first-time
 * contributor) is never reviewed on their own: an open repository would let strangers spend the factory's
 * money. The association is GitHub's approximation of permission, read from the delivery.
 */
export const WRITE_ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'COLLABORATOR'])

/** The branch of a pull request the factory opened: `factory/<issue number>`, in the repository itself. */
const FACTORY_BRANCH = /^factory\/\d+$/

const SHA = /^[0-9a-f]{40}$/i

/** What the pull request's text may weigh in the database; the rest is cut. */
const MAX_TEXT = 20_000

/** Why a pull request is not reviewed from this path, or undefined when it may be. */
export function notReviewed(intent: ToReview): string | undefined {
  if (intent.draft) return 'it is a draft'
  if (intent.authorIsBot) return 'a bot opened it'
  if (!SHA.test(intent.headSha)) return 'its head is not a commit'
  if (!validBranch(intent.baseRef)) return 'its base is not a branch the factory reads'
  if (intent.headRepository === '') return 'its head repository is gone'
  const ours = intent.headRepository.toLowerCase() === intent.repository.toLowerCase()
  if (ours && FACTORY_BRANCH.test(intent.headRef)) return 'the factory opened it'
  if (!WRITE_ASSOCIATIONS.has(intent.authorAssociation)) {
    return `its author is ${intent.authorAssociation}, not someone with write access`
  }
  return undefined
}

/**
 * Claims the review of a pull request at its head commit, when the repository is enabled, the owner turned
 * the setting on and the pull request is one this path reads. The claim is unique on repository, number and
 * commit, so a redelivery, or a second delivery for a commit already claimed, answers undefined and queues
 * nothing. Returns the id of the new claim.
 */
export async function claimExternalReview(
  tx: Database,
  intent: RoutedIntent,
): Promise<number | undefined> {
  if (intent.kind !== 'pull_request_to_review' || notReviewed(intent)) return undefined
  const [allowed] = await tx
    .select({ id: repository.id })
    .from(repository)
    .where(
      and(
        sql`lower(${repository.fullName}) = lower(${intent.repository})`,
        eq(repository.enabled, true),
        eq(repository.reviewExternalPulls, true),
      ),
    )
  if (!allowed) return undefined
  const [claimed] = await tx
    .insert(externalReview)
    .values({
      repository: intent.repository,
      pullNumber: intent.pullNumber,
      headSha: intent.headSha.toLowerCase(),
      baseRef: intent.baseRef,
      headRepository: intent.headRepository,
      author: intent.authorLogin,
      authorAssociation: intent.authorAssociation,
      title: intent.title.slice(0, 1_000),
      body: intent.body.slice(0, MAX_TEXT),
    })
    .onConflictDoNothing()
    .returning({ id: externalReview.id })
  return claimed?.id
}

async function linkDeliveredStep(db: Database, payload: unknown, repo: string, number: number) {
  const parsed = z
    .object({ issue: z.object({ user: z.object({ id: z.number() }), body: z.string() }) })
    .safeParse(payload)
  if (!parsed.success || !byFactory(parsed.data.issue.user.id, appBotUserId())) return
  const body = parsed.data.issue.body
  const match = /<!-- loopfactory:request:([\w:-]+):([1-9]\d{0,9}) -->$/.exec(body.trimEnd())
  if (!match || !requestMarked(body, match[1] + ':' + match[2]) || Number(match[2]) > 2147483647)
    return
  const [parent] = await db
    .select({ id: businessRequest.planId })
    .from(businessRequest)
    .where(
      and(
        eq(businessRequest.submissionId, match[1]),
        sql`lower(${businessRequest.repository})=lower(${repo})`,
      ),
    )
  if (!parent?.id || (await linkedElsewhere(db, repo, number, match[1] + ':' + match[2]))) return
  await db
    .update(planItem)
    .set({
      issueNumber: number,
      issueUrl: `https://github.com/${repo}/issues/${number}`,
      started: true,
      filingAt: null,
    })
    .where(
      and(
        eq(planItem.id, Number(match[2])),
        eq(planItem.planId, parent.id),
        isNotNull(planItem.filingAt),
        isNull(planItem.issueNumber),
        eq(planItem.selected, true),
      ),
    )
}
