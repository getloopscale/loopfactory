import { and, eq, inArray, isNull } from 'drizzle-orm'

import { fileOnce } from '../coordinator/file-once'
import type { CoordinatorMode } from '../coordinator/mode'
import type { Database } from '../db'
import { agentRun, improvementProposal, scorerBackfill, scorerVerdict, task } from '../db/schema'
import type { CreatedIssue, NewIssue } from '../github/issues-api'
import { loadPass } from '../trace/record'

import { parseVerdict } from './answer'
import {
  BACKFILL_FIRST,
  PER_PASS,
  decideGroups,
  pairsToJudge,
  proposalSignature,
  type GroupDecision,
  type Pair,
} from './decide'
import { judgeMessage, reworkSeen, taskJudgeMessage, type PassIssue } from './evidence'
import {
  groupFacts,
  judgeable,
  judgeableBetween,
  listedVerdicts,
  openFailures,
  pendingBackfills,
  FINISHED_STAGES,
  rateOf,
  taskHistory,
  type IssueState,
} from './facts'
import type { ScorerJudge } from './judge'
import { SELF_IMPROVEMENT_LABELS, proposalIssue } from './proposal'
import {
  SCORERS,
  failed,
  judgesTask,
  labelOf,
  scorerOf,
  type Scorer,
  type ScorerKey,
} from './scorers'

/**
 * The only module of the self-improvement with side effects (#1098, #1100): it asks the judges, records every
 * verdict and, when the failures of a scorer and role are due, records a proposal and, in `auto`, files it as
 * an issue on the factory's own repository. It changes no agent and opens no pull request: the issue goes
 * through the factory like any other, and a change to an agent's instructions is handed to the owner.
 */

export type SelfImprovementMode = CoordinatorMode

export type ScoringDeps = {
  db: Database
  now?: () => Date
  /** The share of passes each scorer judges on the hourly sample, a percentage; 0 for one turned off. */
  rate: (scorer: ScorerKey) => number
  judge: (scorer: ScorerKey) => ScorerJudge
  /** The model each scorer's judge runs on, recorded with its verdicts. */
  modelOf: (scorer: ScorerKey) => string
  /** The issue a task was created from. */
  readIssue: (repository: string, number: number) => Promise<PassIssue>
  /** The factory's own repository, where a proposal is filed. */
  repository: string
  issueState: IssueState
  ensureLabels: (repository: string, labels: typeof SELF_IMPROVEMENT_LABELS) => Promise<void>
  openIssue: (repository: string, issue: NewIssue) => Promise<CreatedIssue>
}

export type ScoringResult = {
  judged: number
  failed: number
  /** An answer that did not parse, or a pass with no steps left: recorded, and not asked again. */
  invalid: number
  /** A judge or an issue read that failed: nothing recorded, so the next pass asks again. */
  retry: number
  proposed: number
}

type VerdictRow = typeof scorerVerdict.$inferInsert

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const unjudged = (
  reason: string,
): Pick<VerdictRow, 'outcome' | 'judged' | 'failed' | 'reason'> => ({
  outcome: 'error',
  judged: false,
  failed: false,
  reason,
})

/** One verdict, or undefined when the pass should be asked about again on a later pass. */
async function judgeOne(deps: ScoringDeps, pair: Pair): Promise<VerdictRow | undefined> {
  const scorer = scorerOf(pair.scorer)!
  if (judgesTask(scorer)) {
    const [owner] = await deps.db
      .select({
        id: task.id,
        repository: task.repository,
        issueNumber: task.issueNumber,
        stage: task.stage,
        awaitingCiSha: task.awaitingCiSha,
      })
      .from(agentRun)
      .innerJoin(task, eq(task.id, agentRun.taskId))
      .where(eq(agentRun.id, pair.runId))
    if (!owner) return undefined
    if (!FINISHED_STAGES.includes(owner.stage) || owner.awaitingCiSha !== null) {
      throw new TaskMoved(owner.id)
    }
    const base = {
      runId: pair.runId,
      taskId: owner.id,
      scorer: scorer.key,
      role: pair.role,
      judgeModel: deps.modelOf(scorer.key),
    }
    return judgeTask(deps, scorer, owner, base)
  }
  const pass = await loadPass(deps.db, pair.runId)
  if (!pass) return undefined
  const base = {
    runId: pair.runId,
    taskId: pass.task.id,
    scorer: scorer.key,
    role: pair.role,
    judgeModel: deps.modelOf(scorer.key),
  }
  const issue = scorer.needsIssue
    ? await deps.readIssue(pass.task.repository, pass.task.issueNumber)
    : undefined
  const { response, cost } = await deps.judge(scorer.key)(judgeMessage({ scorer, ...pass, issue }))
  return verdictOf(scorer, base, response, cost)
}

type VerdictBase = Pick<VerdictRow, 'runId' | 'taskId' | 'scorer' | 'role' | 'judgeModel'>

/** The label a scorer of a task records, with no judge, for a task approved in its first round with no rework. */
const NO_REWORK = 'no_avoidable_rework'

/**
 * The verdict of a scorer of a whole task (#1236), recorded on the task's first builder pass. A task that shows no
 * rework at all passes without a judge: there is nothing it could have avoided.
 */
async function judgeTask(
  deps: ScoringDeps,
  scorer: Scorer,
  owner: { id: number; repository: string; issueNumber: number },
  base: VerdictBase,
): Promise<VerdictRow> {
  const history = await taskHistory(deps.db, owner.id)
  const clean = labelOf(scorer, NO_REWORK)
  if (!reworkSeen(history) && clean) {
    return {
      ...base,
      outcome: 'judged',
      label: clean.value,
      score: clean.score,
      judged: clean.judged,
      failed: failed(clean),
      reason: 'approved in its first review round with no rework: no judge was asked',
      cause: null,
      costUsd: 0,
    }
  }
  const issue = scorer.needsIssue
    ? await deps.readIssue(owner.repository, owner.issueNumber)
    : undefined
  const { response, cost } = await deps.judge(scorer.key)(
    taskJudgeMessage({ scorer, task: owner, history, issue }),
  )
  return verdictOf(scorer, base, response, cost)
}

function verdictOf(scorer: Scorer, base: VerdictBase, response: string, cost: number): VerdictRow {
  const answer = parseVerdict(scorer, response)
  if (!answer) {
    return { ...base, ...unjudged('the judge gave no verdict that reads'), costUsd: cost }
  }
  return {
    ...base,
    outcome: 'judged',
    label: answer.label.value,
    score: answer.label.score,
    judged: answer.label.judged,
    failed: failed(answer.label),
    reason: answer.reason,
    cause: answer.cause,
    costUsd: cost,
  }
}

/** The task left its finished stage since it was picked: the pair waits until its history settles again. */
class TaskMoved extends Error {
  constructor(taskId: number) {
    super(`task ${taskId} moved since it was picked`)
    this.name = 'TaskMoved'
  }
}

/** The issue of a task could not be read: the pair waits for a later pass, and the judge was not asked. */
class IssueUnread extends Error {
  constructor(repository: string, cause: unknown) {
    super(`${repository}: the issue could not be read: ${message(cause)}`)
    this.name = 'IssueUnread'
  }
}

/**
 * The issue reader for one pass of the cron: once a repository's issue could not be read, the other issues of
 * that repository are not asked for in the same pass, so a repository GitHub refuses costs one request a pass.
 */
function onceRefused(read: ScoringDeps['readIssue']): ScoringDeps['readIssue'] {
  const refused = new Map<string, IssueUnread>()
  return async (repository, number) => {
    const before = refused.get(repository)
    if (before) throw before
    try {
      return await read(repository, number)
    } catch (error) {
      const unread = new IssueUnread(repository, error)
      refused.set(repository, unread)
      console.error(
        JSON.stringify({ event: 'scorer_issue_unread', repository, error: unread.message }),
      )
      throw unread
    }
  }
}

/** How much of a pass of the cron is spent: the verdicts recorded and the judges that threw. */
type Spent = { recorded: number; thrown: number }

const full = (spent: Spent) => spent.recorded >= PER_PASS || spent.thrown >= PER_PASS

/**
 * Judges `pairs` in order until `limit` verdicts are recorded for them or the pass is full. A pair whose issue
 * could not be read takes no place, since it asked no judge; a judge that throws does, so a provider that is
 * down ends the pass after `PER_PASS` tries. It answers how many pairs it left without a verdict.
 */
async function judgePairs(
  deps: ScoringDeps,
  pairs: readonly Pair[],
  limit: number,
  spent: Spent,
  result: ScoringResult,
): Promise<number> {
  let own = 0
  let left = pairs.length
  for (const pair of pairs) {
    if (own >= limit || full(spent)) break
    let row: VerdictRow | undefined
    try {
      row = await judgeOne(deps, pair)
    } catch (error) {
      result.retry++
      if (error instanceof IssueUnread || error instanceof TaskMoved) continue
      spent.thrown++
      console.error(
        JSON.stringify({
          event: 'scorer_judge_failed',
          ...pair,
          error: message(error).slice(0, 600),
        }),
      )
      continue
    }
    if (!row) {
      // The pass kept no steps, so no judge can read it: recorded once, so it is not looked at again.
      const [run] = await loadTask(deps.db, pair.runId)
      if (!run) {
        left--
        continue
      }
      row = {
        runId: pair.runId,
        taskId: run.taskId,
        scorer: pair.scorer,
        role: pair.role,
        judgeModel: deps.modelOf(pair.scorer),
        ...unjudged('the pass kept no steps to read'),
      }
    }
    await deps.db.insert(scorerVerdict).values(row).onConflictDoNothing()
    own++
    left--
    spent.recorded++
    if (row.outcome === 'error') result.invalid++
    else {
      result.judged++
      if (row.failed) result.failed++
    }
  }
  return left
}

type Backfill = Awaited<ReturnType<typeof pendingBackfills>>[number]

/** The pairs a backfill still has to judge: its scorer over the passes of its period, at its own sample. */
async function backfillPairs(deps: ScoringDeps, backfill: Backfill, now: Date): Promise<Pair[]> {
  const { passes, judged } = await judgeableBetween(deps.db, backfill.fromAt, backfill.toAt, now)
  return pairsToJudge(passes, [backfill.scorer], judged, () => backfill.sample)
}

/**
 * Judges what the owner asked for, oldest request first, up to `limit` verdicts, and ends a request once none
 * of its pairs is left. One that still has a pair the judge could not be asked about stays open.
 */
async function judgeBackfills(
  deps: ScoringDeps,
  now: Date,
  limit: number,
  spent: Spent,
  result: ScoringResult,
) {
  let taken = 0
  for (const backfill of await pendingBackfills(deps.db)) {
    if (taken >= limit || full(spent)) break
    const before = spent.recorded
    const pairs = await backfillPairs(deps, backfill, now)
    const left = await judgePairs(deps, pairs, limit - taken, spent, result)
    taken += spent.recorded - before
    if (left > 0) continue
    await deps.db
      .update(scorerBackfill)
      .set({ doneAt: now })
      .where(and(eq(scorerBackfill.id, backfill.id), isNull(scorerBackfill.doneAt)))
  }
}

/**
 * One pass of judging, `PER_PASS` verdicts at most: a backfill the owner asked for takes the first
 * `BACKFILL_FIRST`, the hourly sample what is left, and the backfill again what the sample did not use.
 */
async function judgePasses(base: ScoringDeps, now: Date, result: ScoringResult) {
  const deps = { ...base, readIssue: onceRefused(base.readIssue) }
  const spent: Spent = { recorded: 0, thrown: 0 }
  await judgeBackfills(deps, now, BACKFILL_FIRST, spent, result)
  const { passes, judged } = await judgeable(deps.db, now)
  await judgePairs(deps, pairsToJudge(passes, SCORERS, judged, deps.rate), PER_PASS, spent, result)
  await judgeBackfills(deps, now, PER_PASS, spent, result)
}

async function loadTask(db: Database, runId: number) {
  const rows = await db
    .select({ taskId: agentRun.taskId })
    .from(agentRun)
    .where(eq(agentRun.id, runId))
  return rows.flatMap((row) => (row.taskId === null ? [] : [{ taskId: row.taskId }]))
}

type Propose = Extract<GroupDecision, { action: 'propose' }>
type ProposalRow = typeof improvementProposal.$inferInsert

/** Records one proposal and, in `auto`, files it and marks the verdicts it lists as covered. */
async function proposeOne(deps: ScoringDeps, decision: Propose, now: Date): Promise<ProposalRow> {
  const { mode } = decision
  const scorer = scorerOf(decision.scorer)!
  const signature = proposalSignature(decision.scorer, decision.role, decision.verdictIds)
  const rate = await rateOf(deps.db, decision, now)
  const base = {
    scorer: decision.scorer,
    role: decision.role,
    mode,
    signature,
    verdictIds: decision.verdictIds,
    passRate: rate.judged === 0 ? null : rate.passed / rate.judged,
  }
  const issue = proposalIssue({
    scorer,
    role: decision.role,
    verdicts: await listedVerdicts(deps.db, decision.verdictIds),
    rate,
    factoryRepository: deps.repository,
  })
  if (mode === 'trial') {
    return { ...base, outcome: 'proposed', reason: `would file: ${issue.title}` }
  }
  try {
    const done = await fileOnce(
      deps.db,
      { signature, repository: deps.repository, now },
      async () => {
        await deps.ensureLabels(deps.repository, SELF_IMPROVEMENT_LABELS)
        return deps.openIssue(deps.repository, issue)
      },
    )
    const number = 'filed' in done ? done.filed.number : done.already
    if (number === null) {
      return { ...base, outcome: 'skipped', reason: 'another pass is filing this signature' }
    }
    return {
      ...base,
      outcome: 'proposed',
      reason: 'filed' in done ? `filed: ${issue.title}` : `already filed as #${number}`,
      issueNumber: number,
    }
  } catch (error) {
    return { ...base, outcome: 'error', reason: message(error).slice(0, 600) }
  }
}

async function proposeDue(
  deps: ScoringDeps,
  mode: 'trial' | 'auto',
  now: Date,
  result: ScoringResult,
) {
  const failures = await openFailures(deps.db, now)
  if (failures.length === 0) return
  const facts = await groupFacts(deps.db, deps.repository, deps.issueState)
  for (const decision of decideGroups(failures, facts, mode, now)) {
    if (decision.action !== 'propose') continue
    const row = await proposeOne(deps, decision, now)
    await deps.db.transaction(async (tx) => {
      const [proposal] = await tx
        .insert(improvementProposal)
        .values(row)
        .returning({ id: improvementProposal.id })
      if (row.issueNumber === undefined || row.issueNumber === null) return
      // Only a filed issue covers its verdicts: a `trial` row leaves them for `auto`.
      await tx
        .update(scorerVerdict)
        .set({ proposalId: proposal!.id })
        .where(
          and(inArray(scorerVerdict.id, decision.verdictIds), isNull(scorerVerdict.proposalId)),
        )
    })
    if (row.outcome === 'proposed') result.proposed++
  }
}

/**
 * One pass: judge the sampled passes that have no verdict yet, then propose for each scorer and role whose
 * failures are due. In `trial` the judges run and every verdict and proposal is recorded, and no issue is filed.
 */
export async function scorePasses(
  deps: ScoringDeps,
  mode: SelfImprovementMode,
): Promise<ScoringResult> {
  const result: ScoringResult = { judged: 0, failed: 0, invalid: 0, retry: 0, proposed: 0 }
  if (mode === 'off') return result
  const now = (deps.now ?? (() => new Date()))()
  await judgePasses(deps, now, result)
  await proposeDue(deps, mode, now, result)
  return result
}
