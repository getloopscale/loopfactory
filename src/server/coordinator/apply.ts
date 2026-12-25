import { appendToIssueBody } from '../factory/request-marker'
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { changePlan, coordinatorAction, repository, task } from '../db/schema'
import type { ChangePlan } from '../factory/change-plan'
import { declaredBlockers } from '../factory/blockers'
import { integrationBranch } from '../factory/branches'
import { release, ReleaseRefused } from '../factory/deliver'
import { issueTextHash, recordFactoryEdit, textWritten } from '../factory/issue-trust'
import { outcome as transition } from '../factory/transitions'
import type { Issue } from '../github/issues'
import type { PromotionApi } from '../github/promotion-api'
import type { IssuesApi } from '../github/issues-api'
import {
  ActionRefused,
  answerByCoordinator,
  mergeBaseByCoordinator,
  rerunChecksByCoordinator,
  resolveElsewhere,
  resolveFinding,
  sendBackByCoordinator,
  type ActionDeps,
} from '../panel/actions'
import { FACTORY_LABEL, FACTORY_LABEL_SPEC } from '../panel/work'

import { baseFixIssue, baseSignature } from './base-fix'
import { rerunDone, type CoordinatorOutcome, type Decision } from './decide'
import { latestPlan, type ReadIssue } from './draft'
import type { RedBase, TaskException } from './exceptions'
import { fileOnce } from './file-once'
import type { CoordinatorMode } from './mode'
import { HOLD_LOCK, moveAhead } from './queue-apply'
import { readHeldTests } from './queue-facts'
import {
  redesignedPlan,
  redesignNote,
  redesignRefusal,
  redesignSection,
  type RedesignDraft,
} from './redesign'
import { COORDINATOR_ACTOR } from './release-train'
import {
  followUpIssue,
  followUpOrigin,
  gapIssue,
  gapNote,
  gapTargetAllowed,
  sameGap,
  infeasibleNamed,
  qualityConfigurationNamed,
  sameFollowUp,
  scopeSection,
  type ScopeDraft,
} from './scope'

/**
 * The only module of the coordinator with side effects. It applies a decision through the panel's own
 * actions, each of which asks `factory/transitions.ts` first, and records it in `coordinator_action`,
 * applied or not. Its only writes of its own are on GitHub: the issue body and the follow-up issue a `scope`
 * needs, the design decision a `redesign` appends to the issue body, and the issue a `fix_base` files on a repository whose integration branch is red, which changes no
 * task; an edit of a task's issue body also records the text it left as the task's (`recordFactoryEdit`). It merges nothing itself: a release goes through `release()` and every refusal of it.
 */

export type ApplyDeps = ActionDeps & {
  issues: Pick<IssuesApi, 'createIssue' | 'updateIssueBody' | 'ensureLabel'>
  readIssue: ReadIssue
  /** Reads the failed checks of a commit and reruns their jobs (`rerun_checks`). */
  ciChecks?: Pick<PromotionApi, 'failedChecks'> & Partial<Pick<PromotionApi, 'rerunFailedJobs'>>
  /** The open issues of a repository that carry a label, as `listOpenIssues` reads them: where a follow-up is looked for. */
  listOpenIssues: (repo: string, label: string | null, token: string) => Promise<Issue[]>
  /** The clock a decision is recorded at, which is what the age of a `wait` is measured against. */
  now?: () => Date
}

/** The labels of the fix of a red base: the factory builds it, and its queue takes it first. */
const BASE_FIX_LABELS = [
  FACTORY_LABEL_SPEC,
  { name: 'bug', color: 'd73a4a', description: "Something isn't working" },
  { name: 'priority:1', color: 'b60205', description: 'The factory takes this issue first' },
]

/** Whether the owner enabled the repository, which is what lets the `factory` label make a task of an issue. */
async function enabled(deps: ApplyDeps, fullName: string): Promise<boolean> {
  const [repo] = await deps.db
    .select({ enabled: repository.enabled })
    .from(repository)
    .where(eq(repository.fullName, fullName))
  return repo?.enabled ?? false
}

type TaskRow = typeof task.$inferSelect

/** Every follow-up a scope files carries it, so a person finds them, and so does the next scope looking for one. */
export const FOLLOW_UP_LABEL_SPEC = {
  name: 'follow-up',
  color: 'c5def5',
  description: 'Work a scope decision of the factory left out of another issue',
}

/** The follow-up an earlier scope of the task filed, if one did. */
async function followUpOfTask(deps: ApplyDeps, taskId: number): Promise<number | undefined> {
  const [row] = await deps.db
    .select({ number: sql<number>`(${coordinatorAction.draft}->>'followUpIssue')::int` })
    .from(coordinatorAction)
    .where(
      and(
        eq(coordinatorAction.taskId, taskId),
        eq(coordinatorAction.outcome, 'applied'),
        isNotNull(sql`${coordinatorAction.draft}->>'followUpIssue'`),
      ),
    )
    .orderBy(desc(coordinatorAction.id))
    .limit(1)
  return row?.number ?? undefined
}

/** An open issue of the repository that already is this follow-up: one filed for the same issue, or with its title. */
async function openFollowUp(deps: ApplyDeps, row: TaskRow, token: string, title: string) {
  for (const label of [FOLLOW_UP_LABEL_SPEC.name, FACTORY_LABEL]) {
    const open = await deps.listOpenIssues(row.repository, label, token)
    const same = open.find(
      (i) =>
        i.number !== row.issueNumber && sameFollowUp(i, row.repository, row.issueNumber, title),
    )
    if (same) return same.number
  }
  return undefined
}

/**
 * The follow-up the draft files, once per task: a second scope of the task names the one the first filed, and an
 * open issue that already is the follow-up is named instead of filing another. It is labelled for the factory
 * only for feasible work in an enabled repository when the issue is not itself a follow-up: a follow-up of a
 * follow-up is for a person to triage, so no chain of them grows on its own.
 */
async function fileFollowUp(
  deps: ApplyDeps,
  row: TaskRow,
  token: string,
  draft: ScopeDraft,
  body: string,
) {
  const issue = followUpIssue(draft, row.repository, row.issueNumber)
  if (!issue) return null
  const earlier =
    (await followUpOfTask(deps, row.id)) ?? (await openFollowUp(deps, row, token, issue.title))
  if (earlier !== undefined) return earlier
  const forFactory =
    draft.followUp?.forPerson === false &&
    (await enabled(deps, row.repository)) &&
    !followUpOrigin(body)
  await deps.issues.ensureLabel(row.repository, token, FOLLOW_UP_LABEL_SPEC)
  const labels = [...(forFactory ? [FACTORY_LABEL] : []), FOLLOW_UP_LABEL_SPEC.name]
  return (await deps.issues.createIssue(row.repository, token, { ...issue, labels })).number
}

/**
 * Files the framework gap issue a review asked the builder for, in the repository the draft names and with that
 * repository's own token, then sends the task back naming it. An open issue with the same title is named instead of
 * filing another. Never falls back to another repository: a refusal is a failure the row records.
 */
async function fileGap(deps: ApplyDeps, row: TaskRow, draft: ScopeDraft): Promise<Performed> {
  const issue = gapIssue(draft, row.repository, row.issueNumber)!
  const allowed = gapTargetAllowed(draft, row.repository, await enabled(deps, issue.repository))
  if (!allowed) {
    throw new ActionRefused(
      `${issue.repository} is neither the task's repository nor one the owner enabled`,
    )
  }
  const { token } = await deps.github.installationToken(issue.repository)
  const earlier = await gapOfTask(deps, row.id, issue.repository)
  const number =
    earlier ??
    (await deps.listOpenIssues(issue.repository, null, token)).find((i) => sameGap(i, issue.title))
      ?.number ??
    (
      await deps.issues.createIssue(issue.repository, token, {
        title: issue.title,
        body: issue.body,
      })
    ).number
  const reference = `${issue.repository}#${number}`
  try {
    await sendBackByCoordinator(deps, row.id, gapNote(draft, reference), { fromReview: true })
  } catch (error) {
    throw new GapFiled(reference, error)
  }
  return { done: `filed the gap issue ${reference}`, gapIssue: reference }
}

/** A send-back that failed after the gap issue existed: the row keeps the reference, so a retry reuses it. */
class GapFiled extends Error {
  constructor(
    readonly reference: string,
    readonly original: unknown,
  ) {
    super(original instanceof Error ? original.message : String(original))
  }
}

/** The gap issue an earlier decision of the task filed or found in the repository, as `owner/name#N`'s number. */
async function gapOfTask(
  deps: ApplyDeps,
  taskId: number,
  repo: string,
): Promise<number | undefined> {
  const rows = await deps.db
    .select({ reference: sql<string>`${coordinatorAction.draft}->>'gapIssue'` })
    .from(coordinatorAction)
    .where(
      and(
        eq(coordinatorAction.taskId, taskId),
        isNotNull(sql`${coordinatorAction.draft}->>'gapIssue'`),
      ),
    )
    .orderBy(desc(coordinatorAction.id))
  const found = rows.map((r) => r.reference).find((r) => r.startsWith(`${repo}#`))
  return found ? Number(found.slice(repo.length + 1)) : undefined
}

/** The coordinator edits GitHub issues only: a Linear item is escalated to a person instead of half-edited. */
function refuseLinear(row: { source: string; displayIdentifier: string | null }, action: string) {
  if (row.source === 'linear') {
    throw new ActionRefused(
      `the coordinator cannot ${action} ${row.displayIdentifier ?? 'a Linear item'}: it only edits GitHub issues`,
    )
  }
}

/**
 * Scopes the task: asks the transition table before anything reaches GitHub, files the follow-up, appends
 * the decision to the issue body and sends the task back on its branch with the note. Returns the number
 * of the follow-up, or null when the draft filed none.
 */
async function scope(deps: ApplyDeps, taskId: number, draft: ScopeDraft): Promise<Performed> {
  const [row] = await deps.db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new ActionRefused(`task ${taskId} does not exist`)
  const allowed = transition(row, 'coordinator_send_back')
  if (allowed.kind !== 'action') throw new ActionRefused(allowed.reason)
  refuseLinear(row, 'scope')
  const { token } = await deps.github.installationToken(row.repository)
  if (draft.gap) return fileGap(deps, row, draft)
  const read = await deps.readIssue(row.repository, row.issueNumber, token)
  const { body } = read
  const followUp = await fileFollowUp(deps, row, token, draft, body)
  const section = scopeSection(draft, new Date().toISOString().slice(0, 10), followUp ?? undefined)
  const updated = appendToIssueBody(body, section)
  await deps.issues.updateIssueBody(row.repository, token, row.issueNumber, updated)
  await recordFactoryEdit(deps.db, taskId, read, textWritten(read, updated))
  await sendBackByCoordinator(deps, taskId, draft.note, { fromReview: true })
  return { followUpIssue: followUp }
}

/**
 * Changes the design of the task's issue (#1354): asks the transition table before anything reaches GitHub, appends
 * the factory's design decision to the issue body, records the text it left as the factory's, and sends the task back
 * on its branch with a note pointing at the section.
 */
async function redesign(
  deps: ApplyDeps,
  taskId: number,
  draft: RedesignDraft,
  before: Decision['redesignIssue'],
): Promise<Performed> {
  if (!before) throw new ActionRefused('the redesign has no verified issue')
  const section = redesignSection(draft, new Date().toISOString().slice(0, 10))
  const updated = appendToIssueBody(before.body, section)
  const written = textWritten(before, updated)
  let edited = false
  // Commit the plan and hash independently of intake. A queue failure cannot undo the issue edit.
  const save = async (tx: Database) => {
    const [row] = await tx.select().from(task).where(eq(task.id, taskId)).for('update')
    if (!row) throw new ActionRefused(`task ${taskId} does not exist`)
    const allowed = transition(row, 'coordinator_send_back')
    if (allowed.kind !== 'action') throw new ActionRefused(allowed.reason)
    refuseLinear(row, 'redesign')
    if (row.issueTextHash !== before.hash || row.headSha !== before.headSha) {
      throw new ActionRefused('the task changed during redesign')
    }
    // A failed send-back records a failed action, but the design already changed.
    const [prior] = await tx
      .select({ id: changePlan.id })
      .from(changePlan)
      .where(and(eq(changePlan.taskId, taskId), eq(changePlan.harness, 'coordinator')))
      .limit(1)
    if (prior) throw new ActionRefused('the coordinator already redesigned this task')
    const latest = await latestPlan(tx, taskId)
    if (latest?.id !== before.planId) throw new ActionRefused('the plan changed during redesign')
    const plan = redesignedPlan(latest?.plan as ChangePlan | undefined, draft)
    if (!plan)
      throw new ActionRefused('the redesign does not identify valid acceptance entries to replace')
    const baseSha = latest?.baseSha ?? before.headSha
    const { token } = await deps.github.installationToken(row.repository)
    const read = await deps.readIssue(row.repository, row.issueNumber, token)
    const expected = edited ? issueTextHash(written.title, written.body) : before.hash
    if (issueTextHash(read.title, read.body) !== expected) {
      throw new ActionRefused('the issue changed after the redesign was drafted')
    }
    // Stage both writes before the external edit. A refused GitHub write rolls both back.
    await tx.insert(changePlan).values({ taskId, baseSha, harness: 'coordinator', plan })
    await recordFactoryEdit(tx, taskId, before, written)
    if (!edited) {
      try {
        await deps.issues.updateIssueBody(row.repository, token, row.issueNumber, updated)
      } catch (error) {
        // GitHub may have applied the PATCH before its response was lost. Only the
        // exact edit we staged can confirm it. Never repeat the PATCH or adopt another edit.
        const after = await deps.readIssue(row.repository, row.issueNumber, token)
        if (after.title !== written.title || after.body !== written.body) throw error
      }
      edited = true
    }
  }
  try {
    await deps.inTransaction(save)
  } catch (error) {
    if (!edited) throw error
    // GitHub confirmed the edit but the commit failed. Retry only the guarded database
    // writes, once, while GitHub still holds exactly the text we sent.
    await deps.inTransaction(save)
  }
  await sendBackByCoordinator(deps, taskId, redesignNote(draft), { fromReview: true })
  return { done: 'wrote the design decision into the issue' }
}

/**
 * Files the fix of a red integration branch, once per repository, branch and set of checks (`fileOnce`): an
 * issue whose earlier one was closed is filed again. Answers what became of it, for the record.
 */
async function fixBase(deps: ApplyDeps, base: RedBase): Promise<string> {
  const repo = base.repository
  const { token } = await deps.github.installationToken(repo)
  const labels = (await enabled(deps, repo)) ? BASE_FIX_LABELS : BASE_FIX_LABELS.slice(1)
  const claim = { signature: baseSignature(base), repository: repo, now: new Date() }
  const done = await fileOnce(
    deps.db,
    claim,
    async (previous) => {
      for (const label of labels) await deps.issues.ensureLabel(repo, token, label)
      const issue = baseFixIssue(base, previous)
      return deps.issues.createIssue(repo, token, { ...issue, labels: labels.map((l) => l.name) })
    },
    async (number) => (await deps.readIssue(repo, number, token)).state === 'closed',
  )
  if ('filed' in done) return `filed as ${repo}#${done.filed.number}`
  return done.already === null
    ? 'another pass is filing it'
    : `already filed as ${repo}#${done.already}, still open`
}

/** The commit of an exception's head: a handoff or a failure is `<sha>@<event id>`. */
export const bareSha = (head: string) => head.split('@')[0]

/**
 * Reruns the failed jobs of the task's head, once per commit: an applied `rerun_checks` the task already has on this
 * commit (on whatever exception) leaves the next one to a person. The panel's action asks the transition table.
 */
async function rerunChecks(deps: ApplyDeps, exception: TaskException): Promise<string> {
  const ci = deps.ciChecks
  const sha = bareSha(exception.head)
  if (!ci?.rerunFailedJobs || sha === 'none') {
    throw new ActionRefused('no commit or no way to read its checks to rerun')
  }
  // A repository that keeps the merge reruns no check, whatever decided it (#1566): read here, before GitHub.
  const [repo] = await deps.db
    .select({ delivery: repository.delivery })
    .from(repository)
    .innerJoin(task, eq(task.repository, repository.fullName))
    .where(eq(task.id, exception.taskId))
  if (exception.firstRunOnly || repo?.delivery === 'pull_request') {
    throw new ActionRefused(
      'this repository keeps the merge: every check must pass on its first run, so none is rerun',
    )
  }
  const earlier = await deps.db
    .select({
      exceptionKind: coordinatorAction.exceptionKind,
      headSha: coordinatorAction.headSha,
      action: coordinatorAction.action,
      outcome: coordinatorAction.outcome,
    })
    .from(coordinatorAction)
    .where(
      and(
        eq(coordinatorAction.taskId, exception.taskId),
        eq(coordinatorAction.action, 'rerun_checks'),
      ),
    )
  if (rerunDone(earlier, sha)) {
    throw new ActionRefused(`the checks of ${sha.slice(0, 7)} were already rerun once`)
  }
  return rerunChecksByCoordinator(
    deps,
    exception.taskId,
    { failedChecks: ci.failedChecks, rerunFailedJobs: ci.rerunFailedJobs },
    sha,
  )
}

/** What carrying out a decision left: the follow-up a scope filed (null for none), or what a fix became. */
type Performed = {
  followUpIssue?: number | null
  done?: string
  /** The gap issue a scope filed, as `owner/name#N`, kept even when the send-back after it failed. */
  gapIssue?: string
  /** The comment that answered a question of the builder, and the question: what `poll-answers` trusts. */
  answered?: { answerCommentId: string; questionId: number }
}

/** The open issue a `Blocked by` line names is added to the task's issue, once. */
async function blockedBy(deps: ApplyDeps, taskId: number, blocker: number): Promise<string> {
  const [row] = await deps.db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new ActionRefused(`task ${taskId} does not exist`)
  const allowed = transition(row, 'coordinator_blocked_by')
  if (allowed.kind !== 'action') throw new ActionRefused(allowed.reason)
  // Only a task in `intake` has its `Blocked by` lines read, and a task that waits for an answer never goes there.
  if (row.stage === 'waiting')
    throw new ActionRefused('a task that waits for an answer is not blocked by an issue')
  refuseLinear(row, 'declare a blocker on')
  if (blocker === row.issueNumber) throw new ActionRefused('an issue cannot block itself')
  const { token } = await deps.github.installationToken(row.repository)
  const named = await deps.readIssue(row.repository, blocker, token)
  if (named.state !== 'open') throw new ActionRefused(`#${blocker} is not an open issue`)
  const issue = await deps.readIssue(row.repository, row.issueNumber, token)
  const declared = declaredBlockers(issue.body, row.repository)
  const named_ = declared.some((ref) => ref.repository === row.repository && ref.number === blocker)
  if (!named_) {
    const body = appendToIssueBody(issue.body, `Blocked by #${blocker}`)
    await deps.issues.updateIssueBody(row.repository, token, row.issueNumber, body)
    await recordFactoryEdit(deps.db, taskId, issue, textWritten(issue, body))
  }
  // A task that stopped is not read again by itself: queue its run, which waits on the blocker before it starts.
  if (row.stage !== 'intake') {
    await sendBackByCoordinator(
      deps,
      taskId,
      `The coordinator found that #${blocker} has to be done first: the run waits for it.`,
    )
  }
  return named_
    ? `#${blocker} was already named as a blocker`
    : `added "Blocked by #${blocker}" to the issue`
}

/** Resolves the task elsewhere only on a commit the integration branch holds: a run alone proves nothing the factory can read. */
async function resolveWithEvidence(
  deps: ApplyDeps,
  taskId: number,
  evidence: { commit?: string; run?: string },
  why: string,
): Promise<string> {
  const commit = evidence.commit
  if (!commit) throw new ActionRefused('name the commit that holds the work: a run is not checked')
  const [row] = await deps.db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new ActionRefused(`task ${taskId} does not exist`)
  const [config] = await deps.db
    .select({ baseBranch: repository.baseBranch })
    .from(repository)
    .where(eq(repository.fullName, row.repository))
  const branch = integrationBranch(config ?? {})
  const { token } = await deps.github.installationToken(row.repository)
  const head = await deps.api.branchHead(row.repository, token, branch)
  if (!head || !(await deps.api.contains(row.repository, token, head, commit))) {
    throw new ActionRefused(`${branch} does not hold ${commit}`)
  }
  await resolveElsewhere(deps, taskId, `Resolved by ${commit}, which ${branch} holds. ${why}`)
  return `resolved by ${commit.slice(0, 7)}`
}

type Applier = (
  deps: ApplyDeps,
  exception: TaskException,
  decision: Decision,
) => Promise<Performed | undefined>

async function applyAnswer(
  deps: ApplyDeps,
  exception: TaskException,
  decision: Decision,
): Promise<Performed> {
  const questionId = Number(/^question:(\d+)$/.exec(exception.head)?.[1])
  if (!questionId) throw new ActionRefused('the exception names no question to answer')
  const reply = decision.answerText ?? ''
  const commentId = await answerByCoordinator(deps, exception.taskId, questionId, reply)
  return {
    done: `answered in comment ${commentId}`,
    answered: { answerCommentId: commentId, questionId },
  }
}

async function applyResolve(
  deps: ApplyDeps,
  exception: TaskException,
  decision: Decision,
): Promise<Performed | undefined> {
  if (!decision.evidenceFor) return undefined
  const done = await resolveWithEvidence(
    deps,
    exception.taskId,
    decision.evidenceFor,
    decision.reason,
  )
  return { done }
}

const APPLIERS: Partial<Record<Decision['action'], Applier>> = {
  send_back: async (deps, exception, decision) => {
    await sendBackByCoordinator(deps, exception.taskId, decision.note ?? '')
    return {}
  },
  merge_base: async (deps, exception, decision) => {
    await mergeBaseByCoordinator(deps, exception.taskId, decision.note ?? '')
    return {}
  },
  review_again: async (deps, exception) => {
    await sendBackByCoordinator(deps, exception.taskId, '')
    return {}
  },
  retry_from_finding: async (deps, _exception, decision) => {
    await resolveFinding(deps, decision.findingId!, 'retry', { automatic: true })
    return {}
  },
  scope: async (deps, exception, decision) =>
    decision.draft ? await scope(deps, exception.taskId, decision.draft) : undefined,
  redesign: async (deps, exception, decision) =>
    decision.redesign
      ? await redesign(deps, exception.taskId, decision.redesign, decision.redesignIssue)
      : undefined,
  release: async (deps, exception, decision) => {
    if (!decision.bump) return undefined
    await release(deps, exception.taskId, {
      bump: decision.bump,
      actor: COORDINATOR_ACTOR,
      expectedHead: exception.verifiedHead,
    })
    return {}
  },
  answer: applyAnswer,
  blocked_by: async (deps, exception, decision) =>
    decision.blockedBy === undefined
      ? undefined
      : { done: await blockedBy(deps, exception.taskId, decision.blockedBy) },
  resolve_elsewhere: applyResolve,
  rerun_checks: async (deps, exception) => ({ done: await rerunChecks(deps, exception) }),
  fix_base: async (deps, _exception, decision) =>
    decision.base ? { done: await fixBase(deps, decision.base) } : undefined,
}

/** Carries out a decision that changes something. Escalating and waiting change nothing, so they never come here. */
async function perform(
  deps: ApplyDeps,
  exception: TaskException,
  decision: Decision,
): Promise<Performed> {
  const performed = await APPLIERS[decision.action]?.(deps, exception, decision)
  if (!APPLIERS[decision.action]) {
    throw new Error(`the coordinator has no way to apply ${decision.action}`)
  }
  if (!performed) {
    throw new ActionRefused(`the ${decision.action} decision lacks what it needs to be applied`)
  }
  return performed
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

type Carried = {
  outcome: CoordinatorOutcome
  reason: string
  /** The follow-up a scope filed (null for none); absent when nothing was applied. */
  followUpIssue?: number | null
  answered?: Performed['answered']
  /** The gap issue a scope filed, as `owner/name#N`, kept even when the send-back after it failed. */
  gapIssue?: string
}

/** A decision that was refused or failed, logged with its context, so a person sees it as well as the next pass. */
function notCarried(
  exception: TaskException,
  decision: Decision,
  outcome: 'refused' | 'failed',
  why: string,
): Carried {
  console.error(
    JSON.stringify({
      event: `coordinator_${outcome}`,
      taskId: exception.taskId,
      exception: exception.kind,
      head: exception.head,
      action: decision.action,
      error: why,
    }),
  )
  return { outcome, reason: `${decision.reason}. It was ${outcome}: ${why}` }
}

/** Why a decision may not be applied at all, whatever the mode, or nothing. */
function forbidden(decision: Decision): string | undefined {
  if (decision.redesign) return redesignRefusal(decision.redesign)
  if (!decision.draft) return undefined
  const named = qualityConfigurationNamed(decision.draft)
  if (named)
    return `the draft names ${named}, and no quality gate is loosened to make a review converge`
  const infeasible = infeasibleNamed(decision.draft)
  return infeasible
    ? `the draft puts in scope ${infeasible}, which the factory cannot do from its sandbox`
    : undefined
}

/** A decision only recorded; the issue a `fix_base` would file is logged too, so its text can be read first. */
function inTrial(exception: TaskException, decision: Decision): Carried {
  if (decision.action === 'fix_base' && decision.base) {
    const { title } = baseFixIssue(decision.base)
    console.log(
      JSON.stringify({
        event: 'coordinator_fix_base_trial',
        taskId: exception.taskId,
        repository: decision.base.repository,
        signature: baseSignature(decision.base),
        title,
      }),
    )
  }
  return { outcome: 'trial', reason: decision.reason }
}

/** What became of the decision, and the reason to record with it. */
async function carryOut(
  deps: ApplyDeps,
  exception: TaskException,
  decision: Decision,
  mode: CoordinatorMode,
): Promise<Carried> {
  if (decision.failure !== undefined) {
    return notCarried(exception, decision, 'failed', decision.failure)
  }
  if (decision.action === 'escalate') return { outcome: 'escalated', reason: decision.reason }
  if (decision.action === 'wait') return { outcome: 'deferred', reason: decision.reason }
  const refusal = forbidden(decision)
  if (refusal) return notCarried(exception, decision, 'refused', refusal)
  if (mode !== 'auto') return inTrial(exception, decision)
  try {
    const { followUpIssue, done, answered, gapIssue } = await perform(deps, exception, decision)
    const reason = done ? `${decision.reason}: ${done}` : decision.reason
    return { outcome: 'applied', reason, followUpIssue, answered, gapIssue }
  } catch (caught) {
    const filed = caught instanceof GapFiled ? caught : undefined
    const error = filed ? filed.original : caught
    const refused = error instanceof ActionRefused || error instanceof ReleaseRefused
    const outcome = refused ? 'refused' : 'failed'
    return {
      ...notCarried(exception, decision, outcome, message(error)),
      gapIssue: filed?.reference,
    }
  }
}

/** What the row keeps of the model's work: the draft with the follow-up it filed, or the unread answer. */
function recordedDraft(decision: Decision, carried: Carried) {
  const extra = { ...(decision.by ? { by: decision.by } : {}), ...carried.answered }
  if (decision.draft) {
    const withGap =
      carried.gapIssue === undefined
        ? decision.draft
        : { ...decision.draft, gapIssue: carried.gapIssue }
    return {
      ...withGap,
      ...extra,
      ...(carried.followUpIssue === undefined ? {} : { followUpIssue: carried.followUpIssue }),
    }
  }
  if (decision.redesign) return { ...decision.redesign, ...extra }
  if (decision.answer !== undefined) return { answer: decision.answer, ...extra }
  return Object.keys(extra).length > 0 ? extra : null
}

/**
 * Applies the decision (or, in `trial`, only records it) and records it once for the exception on its head,
 * with what a model drafted for it and what that cost. A pass that raced another one to the same exception
 * records nothing more.
 */
export async function applyDecision(
  deps: ApplyDeps,
  exception: TaskException,
  decision: Decision,
  mode: CoordinatorMode,
): Promise<CoordinatorOutcome> {
  if (decision.action === 'prioritise' && mode === 'auto' && decision.failure === undefined) {
    return prioritiseAtomically(deps, exception, decision)
  }
  // The first wait says since when the fact is unreadable; the ones after it add nothing to that.
  if (decision.quiet) return 'deferred'
  const carried = await carryOut(deps, exception, decision, mode)
  await record(deps, exception, decision, carried)
  return carried.outcome
}

/**
 * The hold and its record commit together, one pass at a time per repository: another pass never sees the
 * delayed jobs without the applied action (and releases them), nor applies the same decision a second time.
 */
async function prioritiseAtomically(
  deps: ApplyDeps,
  exception: TaskException,
  decision: Decision,
): Promise<CoordinatorOutcome> {
  return deps.db.transaction(async (tx) => {
    await tx.execute(HOLD_LOCK)
    const [done] = await tx
      .select()
      .from(coordinatorAction)
      .where(
        and(
          eq(coordinatorAction.taskId, exception.taskId),
          eq(coordinatorAction.exceptionKind, exception.kind),
          eq(coordinatorAction.headSha, exception.head),
          eq(coordinatorAction.outcome, 'applied'),
        ),
      )
    if (done) return 'applied'
    // One fix at a time per repository: a second one waits for its turn, and is decided again then.
    const [own] = await tx
      .select({ repository: task.repository })
      .from(task)
      .where(eq(task.id, exception.taskId))
    const active = (await readHeldTests(tx)).find(
      (h) => h.repository === own?.repository && h.taskId !== exception.taskId,
    )
    if (active) return 'refused'
    const moved = await moveAhead(tx, exception.taskId)
    const carried: Carried = moved
      ? { outcome: 'applied', reason: decision.reason }
      : notCarried(exception, decision, 'refused', 'its job is no longer waiting in the queue')
    await record({ ...deps, db: tx }, exception, decision, carried)
    return carried.outcome
  })
}

async function record(
  { db, now }: { db: Pick<Database, 'insert'>; now?: () => Date },
  exception: TaskException,
  decision: Decision,
  carried: Carried,
) {
  await db
    .insert(coordinatorAction)
    .values({
      taskId: exception.taskId,
      exceptionKind: exception.kind,
      headSha: exception.head,
      action: decision.action,
      reason: carried.reason,
      outcome: carried.outcome,
      draft: recordedDraft(decision, carried),
      costUsd: decision.costUsd ?? 0,
      at: now?.() ?? new Date(),
    })
    .onConflictDoNothing()
}
