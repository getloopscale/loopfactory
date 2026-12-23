import { and, asc, desc, eq } from 'drizzle-orm'

import { REDESIGN_INSTRUCTIONS } from '../agents/prompts/redesign'
import { SCOPE_INSTRUCTIONS } from '../agents/prompts/scope'
import type { Database } from '../db'
import { changePlan, repository, review, stageEvent, task } from '../db/schema'
import { oneShotAssistant, type AssistantSpec } from '../factory/assistant'
import { integrationBranch } from '../factory/branches'
import { renderChangePlan, type ChangePlan } from '../factory/change-plan'
import { issueTextHash } from '../factory/issue-trust'
import { coordinatorModel } from '../factory/models'
import { roundsNote, type Finding } from '../factory/review'
import type { GithubApp } from '../github/app'
import type { Issue } from '../github/issues'
import type { GithubApi } from '../github/pulls'

import type { Decision } from './decide'
import type { TaskException } from './exceptions'
import { parseRedesignDraft, redesignMessage } from './redesign'
import { lastRounds, reviewsOf as reviewRoundsOf } from './review-same-defect'
import {
  gapTargetAllowed,
  gapTargetNamed,
  parseScopeDraft,
  roundsOfRun,
  scopeMessage,
  type ReviewRound,
  type ScopeDraft,
} from './scope'

/**
 * The step between `decide` and `apply` for a `scope`: it reads what the drafter needs, asks the model and
 * reads its answer. The model drafts text only; the action was already decided, and an answer that does not
 * parse makes the decision an `escalate`.
 */

/** Reads an issue with a token for its repository, as `fetchIssue` does. */
export type ReadIssue = (repo: string, number: number, token: string) => Promise<Issue>

/** A model that answers one message, with what the answer cost. */
export type ScopeDrafter = (message: string) => Promise<{ response: string; cost: number }>

export type DraftDeps = {
  db: Database
  github: GithubApp
  readIssue: ReadIssue
  drafter: ScopeDrafter
  /** The redesign drafter (#1354); without one a `redesign` is escalated. */
  redesigner?: ScopeDrafter
  /** Where the diff summary a redesign reads comes from. */
  api?: Pick<GithubApi, 'changedFiles'>
}

/**
 * The drafter as an assistant: no tools at all. It reads an issue body anybody may have written and answers in
 * one round, where a tool's result never comes back, so it gets no knowledge tool either (#843).
 */
export const SCOPE_DRAFTER_SPEC: AssistantSpec = {
  system: SCOPE_INSTRUCTIONS,
  tools: {},
  asks: {},
  knowledge: false,
}

/** The redesign drafter: no tools at all, for the same reasons as the scope drafter. */
export const REDESIGN_DRAFTER_SPEC: AssistantSpec = {
  system: REDESIGN_INSTRUCTIONS,
  tools: {},
  asks: {},
  knowledge: false,
}

/** The most one draft may spend. */
const DRAFT_BUDGET_USD = 1

/**
 * The drafter on a model, built by `buildAssistant` and run once per call. The key comes from the model's
 * provider, as LoopZero resolves it for the panel's assistants. `FACTORY_COORDINATOR_MODEL` changes the model.
 */
export function modelScopeDrafter(model: string = coordinatorModel()): ScopeDrafter {
  return oneShotAssistant('scope-drafter', model, SCOPE_DRAFTER_SPEC, DRAFT_BUDGET_USD)
}

export function modelRedesignDrafter(model: string = coordinatorModel()): ScopeDrafter {
  return oneShotAssistant('redesign-drafter', model, REDESIGN_DRAFTER_SPEC, DRAFT_BUDGET_USD)
}

async function lastHandoff(db: Database, taskId: number) {
  const [row] = await db
    .select({ detail: stageEvent.detail })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'handoff')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  const detail = (row?.detail ?? {}) as { findings?: Finding[]; attempts?: number }
  return { findings: detail.findings ?? [], attempts: detail.attempts ?? 0 }
}

export async function latestPlan(db: Database, taskId: number) {
  const [row] = await db
    .select()
    .from(changePlan)
    .where(eq(changePlan.taskId, taskId))
    .orderBy(desc(changePlan.id))
    .limit(1)
  return row
}

async function reviewsOf(db: Database, taskId: number): Promise<ReviewRound[]> {
  const rows = await db
    .select({
      round: review.round,
      sha: review.sha,
      verdict: review.verdict,
      summary: review.summary,
      findings: review.findings,
    })
    .from(review)
    .where(eq(review.taskId, taskId))
    .orderBy(asc(review.id))
  return rows.map((r) => ({ ...r, findings: r.findings as Finding[] }))
}

/** The message for the drafter: the issue as GitHub holds it now, the plan and the review rounds. */
async function scopeMessageFor(deps: DraftDeps, taskId: number): Promise<string> {
  const [row] = await deps.db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new Error(`task ${taskId} does not exist`)
  const { token } = await deps.github.installationToken(row.repository)
  const issue = await deps.readIssue(row.repository, row.issueNumber, token)
  const handoff = await lastHandoff(deps.db, taskId)
  const rounds = roundsOfRun(await reviewsOf(deps.db, taskId), handoff.attempts)
  const latest = await latestPlan(deps.db, taskId)
  return scopeMessage({
    repo: row.repository,
    issueNumber: row.issueNumber,
    title: issue.title,
    body: issue.body,
    plan: latest ? renderChangePlan(latest.plan as ChangePlan) : undefined,
    reviews: rounds.reviews,
    findings: handoff.findings,
    roundsNote: roundsNote(handoff.attempts, rounds.counts),
  })
}

/** Why the gap issue of a draft may not be filed where it says, or nothing: the target is named, and the task's or the owner's. */
async function gapRefusal(deps: DraftDeps, taskId: number, draft: ScopeDraft, message: string) {
  if (!draft.gap) return undefined
  if (!gapTargetNamed(draft, message)) {
    return 'the drafter named a repository for the gap issue that neither the issue nor the review names'
  }
  const [own] = await deps.db.select().from(task).where(eq(task.id, taskId))
  const [target] = await deps.db
    .select({ enabled: repository.enabled })
    .from(repository)
    .where(eq(repository.fullName, draft.gap.repository))
  return gapTargetAllowed(draft, own?.repository ?? '', target?.enabled ?? false)
    ? undefined
    : `the gap issue's repository ${draft.gap.repository} is neither the task's nor one the owner enabled`
}

/** How much of an answer that did not parse is kept for a person. */
const ANSWER_MAX = 4_000

/**
 * Fills a `scope` decision with its draft. An answer that does not parse is an `escalate` with the parse
 * error; a read or a model call that throws is kept as the decision's `failure`, so the pass goes on and the
 * row says what happened. Any other decision passes through unchanged.
 */
export async function draftScope(
  deps: DraftDeps,
  exception: TaskException,
  decision: Decision,
): Promise<Decision> {
  if (decision.action !== 'scope') return decision
  let answer: { response: string; cost: number }
  let message: string
  try {
    message = await scopeMessageFor(deps, exception.taskId)
    answer = await deps.drafter(message)
  } catch (error) {
    return { ...decision, failure: error instanceof Error ? error.message : String(error) }
  }
  const parsed = parseScopeDraft(answer.response)
  const unfit = parsed.ok
    ? await gapRefusal(deps, exception.taskId, parsed.draft, message!)
    : undefined
  if (unfit) {
    return {
      action: 'escalate',
      reason: `${decision.reason}, but ${unfit}`,
      answer: answer.response.slice(0, ANSWER_MAX),
      costUsd: answer.cost,
    }
  }
  if (parsed.ok) return { ...decision, draft: parsed.draft, costUsd: answer.cost }
  return {
    action: 'escalate',
    reason: `${decision.reason}, but the drafter's answer could not be used: ${parsed.error}`,
    answer: answer.response.slice(0, ANSWER_MAX),
    costUsd: answer.cost,
  }
}

/** How many changed files the diff summary lists. */
const DIFF_FILES_MAX = 80

/**
 * What the branch changes since the integration branch, one file a line. A summary that cannot be read throws, so the
 * decision fails and no design is drafted without it.
 */
async function diffSummary(
  deps: DraftDeps,
  repo: string,
  headSha: string,
  token: string,
): Promise<string> {
  if (!deps.api) throw new Error('no way to read what the branch changes is set up')
  const [config] = await deps.db
    .select({ baseBranch: repository.baseBranch })
    .from(repository)
    .where(eq(repository.fullName, repo))
  const base = integrationBranch(config ?? {})
  const files = await deps.api.changedFiles(repo, token, base, headSha)
  const listed = files.slice(0, DIFF_FILES_MAX).map((f) => `${f.status} ${f.path}`)
  const more =
    files.length > DIFF_FILES_MAX ? [`and ${files.length - DIFF_FILES_MAX} more files`] : []
  return [`The branch changes ${files.length} files since ${base}:`, ...listed, ...more].join('\n')
}

/** The message for the redesign drafter: the issue as GitHub holds it now, the rounds that found the defect, the diff. */
async function redesignMessageFor(deps: DraftDeps, exception: TaskException) {
  const [row] = await deps.db.select().from(task).where(eq(task.id, exception.taskId))
  if (!row) throw new Error(`task ${exception.taskId} does not exist`)
  if (!row.headSha) throw new Error('the task has no head commit to read what it changes')
  if (!exception.defect) throw new Error('the judge named no defect class to remove')
  const { token } = await deps.github.installationToken(row.repository)
  const { title, body } = await deps.readIssue(row.repository, row.issueNumber, token)
  const hash = issueTextHash(title, body)
  // Check before the model sees the issue. An author could restore the labelled text before apply.
  if (hash !== row.issueTextHash) return undefined
  const rounds = lastRounds(await reviewRoundsOf(deps.db, exception.taskId))
  if (!rounds) throw new Error('the last three review rounds no longer all asked for changes')
  const latest = await latestPlan(deps.db, exception.taskId)
  const message = redesignMessage({
    acceptance: (latest?.plan as ChangePlan | undefined)?.acceptance,
    reference: `${row.repository}#${row.issueNumber}`,
    title,
    body,
    defect: exception.defect,
    rounds,
    diffSummary: await diffSummary(deps, row.repository, row.headSha, token),
  })
  return { message, issue: { title, body, hash, headSha: row.headSha, planId: latest?.id } }
}

/**
 * Fills a `redesign` decision with its draft. No drafter, or an answer that does not parse (a draft with no `files`
 * among them), is an `escalate`; a read or a model call that throws is the decision's `failure`. A draft that declares
 * a protected file is filled in all the same, for `apply.ts` to refuse. Any other decision passes through unchanged.
 */
export async function draftRedesign(
  deps: DraftDeps,
  exception: TaskException,
  decision: Decision,
): Promise<Decision> {
  if (decision.action !== 'redesign') return decision
  if (!deps.redesigner) {
    return { action: 'escalate', reason: `${decision.reason}, but no redesign drafter is set up` }
  }
  let answer: { response: string; cost: number }
  let redesignIssue: Decision['redesignIssue']
  try {
    const input = await redesignMessageFor(deps, exception)
    if (!input) {
      return {
        action: 'escalate',
        reason: 'The issue title and body could not be verified against the task before redesign.',
      }
    }
    redesignIssue = input.issue
    answer = await deps.redesigner(input.message)
  } catch (error) {
    return { ...decision, failure: error instanceof Error ? error.message : String(error) }
  }
  const parsed = parseRedesignDraft(answer.response)
  // A draft that parses is kept even when it declares a protected file: `apply.ts` refuses it (`redesignRefusal`) in
  // every mode, so the row records the draft and the refusal, and the task stays with a person.
  if (parsed.ok) return { ...decision, redesign: parsed.draft, redesignIssue, costUsd: answer.cost }
  return {
    action: 'escalate',
    reason: `${decision.reason}, but the drafter's answer could not be used: ${parsed.error}`,
    answer: answer.response.slice(0, ANSWER_MAX),
    costUsd: answer.cost,
  }
}
