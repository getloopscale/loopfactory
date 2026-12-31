import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { desc, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { repository as repositoryTable, stageEvent, task } from '../db/schema'
import { releaseBranchOf } from '../factory/branches'
import { buildCommit } from '../factory/build-identity'
import { cutToBytes, redactSecrets } from '../factory/transcript'
import { jobBackend } from '../factory/job-backend'
import { holdPullRequest, pullRequestNumber, type HoldApi } from '../factory/pull-request-hold'
import { fetchIssue, issueLabels } from '../github/issues'
import type { GithubApi } from '../github/pulls'
import { NEEDS_APPROVAL } from '../factory/run-types'
import { enterStage, refuseUnlessRunMayRecord } from '../factory/stages'
import { outcome } from '../factory/transitions'
import { evaluationAccess, runCandidate, type EvaluationAccess } from './candidate-sandbox'
import { reviewConfigurationChanged, type EvalCase } from './cases'
import { recordPass, receiptsFolder, type TrialReceipt } from './check-receipt'
import { compareWithBaseline, THRESHOLDS, type Baseline, type CaseResult } from './compare'
import { judgeCase, type Judgement } from './judge-case'
import { recordMerge, type MergeDetail } from '../factory/merge-task'
import { forgetWorker, recordWorker, takeDrain } from '../self-deploy/drain-record'

type Input = { taskId: number; eventId: number; sha: string }
type Draft = {
  integration: string
  sha: string
  pullRequestUrl: string
  reason: string
  cause: 'agent_configuration'
  /** What the work enters `merge` with when its evaluation passes in `auto` (#1482); absent in `trial`. */
  merge?: MergeDetail
  /** The agent configuration the held change touches (#1949); absent or empty, it is taken to touch a reviewing role. */
  configuration?: string[]
} & Record<string, unknown>

export async function queueEvaluation(taskId: number, draft: Draft, comment: string) {
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      await refuseUnlessRunMayRecord(tx as never, taskId)
      return recordEvaluation(tx as never, client, taskId, draft, comment)
    })
  } finally {
    client.release()
  }
}

/** The pending `pr` event of a draft and its `evaluate-change` job, one at a time across held tasks. */
async function recordEvaluation(
  tx: Database,
  client: PoolClient,
  taskId: number,
  draft: Draft,
  comment: string,
  extra: { deployRetry?: number } = {},
) {
  const [event] = await tx
    .insert(stageEvent)
    .values({ taskId, stage: 'pr', detail: { pendingEvaluation: true, draft, comment, ...extra } })
    .returning({ id: stageEvent.id })
  await tx
    .update(task)
    .set({ stage: 'pr', headSha: draft.sha, pullRequestUrl: draft.pullRequestUrl })
    .where(eq(task.id, taskId))
  const input = { taskId, sha: draft.sha, eventId: event.id }
  await jobBackend().enqueueInTransaction(client, {
    name: 'evaluate-change',
    input,
    idempotencyKey: `evaluate-${event.id}`,
    concurrencyKey: 'held-configuration',
  })
  return input
}

async function pending(db: Database, input: Input) {
  const [row] = await db.select().from(task).where(eq(task.id, input.taskId)).for('update')
  if (!row || outcome(row, 'evaluation_due').kind !== 'action' || row.headSha !== input.sha) return
  const [event] = await db
    .select()
    .from(stageEvent)
    .where(eq(stageEvent.taskId, input.taskId))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  if (event?.id !== input.eventId) return
  const detail = event.detail as {
    pendingEvaluation?: boolean
    claimed?: boolean
    /** The last deploy attempt whose drain queued this evaluation again (#1870, #1875). */
    deployRetry?: number
    draft: Draft
    comment: string
  } | null
  if (
    !detail?.pendingEvaluation ||
    detail.draft.sha !== input.sha ||
    row.pullRequestUrl !== detail.draft.pullRequestUrl
  )
    return
  return { row, ...detail }
}

export async function judgeTrial(
  repository: string,
  sha: string,
  cases: EvalCase[],
  baseline: Baseline,
  access: EvaluationAccess,
  signal: AbortSignal,
  run = runCandidate,
  judge = judgeCase,
  stillPending: () => Promise<boolean> = async () => true,
) {
  const results: TrialReceipt['results'] = []
  const measured: CaseResult[] = []
  const apart: NonNullable<TrialReceipt['apart']> = []
  for (const c of cases) {
    // The trusted judge holds a delivery against the tests of the case's reference merge. A case without one (a
    // planted case of the quick set) cannot be judged: it is counted apart, never run, never compared (#1949).
    if (c.original.mergedSha === NO_REFERENCE_MERGE) {
      apart.push({ id: c.id, reason: 'No reference merge for this case' })
      continue
    }
    signal.throwIfAborted()
    if (!(await stillPending())) throw new Error('Approval superseded')
    const start = Date.now()
    const unavailable = (step: string, error: unknown): Judgement => ({
      status: 'unmeasured',
      reason: `Could not ${step} the delivery: ${unavailableCause(error)}`,
    })
    let verdict: Judgement | undefined
    const candidate = await run(access, repository, sha, c, signal).catch((error) => {
      verdict = unavailable('obtain', error)
      return undefined
    })
    signal.throwIfAborted()
    if (!(await stillPending())) throw new Error('Approval superseded')
    if (candidate)
      verdict = await judge(
        { sandbox: access.sandbox, signal, evaluationReadToken: access.github },
        c,
        candidate.delivery,
      ).catch((error) => unavailable('judge', error))
    verdict ??= unavailable('obtain', 'no delivery')
    signal.throwIfAborted()
    results.push({ id: c.id, verdict })
    // Only the judge's `passed` attests a pass: every withheld reference test passed in reports the
    // delivery could not write (#1755). `failed` disproves one; anything else leaves it unproven.
    const passed = verdict.status === 'passed'
    measured.push({
      id: c.id,
      passed,
      reason: verdict.status,
      ...(passed || verdict.status === 'failed' ? {} : { cause: 'environment' as const }),
      durationMs: Date.now() - start,
      costUsd: 0,
      costComplete: false,
      attempts: 0,
      reviewRounds: 0,
    })
  }
  return {
    results,
    comparison: compareWithBaseline(measured, baseline, THRESHOLDS),
    ...(apart.length ? { apart } : {}),
  }
}

/** The id a planted case carries for its reference merge. Any other id is judged, a malformed one included. */
const NO_REFERENCE_MERGE = '0'.repeat(40)

type Github = {
  api: HoldApi & Pick<GithubApi, 'branchHead' | 'readFile' | 'contains' | 'defaultBranch'>
  /** The task's issue as it is now, whose labels decide an approval in `auto` (#1482); `fetchIssue` by default. */
  issue?: (repo: string, number: number, token: string) => Promise<{ labels: unknown }>
  token: (repo: string) => Promise<string>
}

type Trusted = { trustedCommit: string; quick: EvalCase[]; baseline: Baseline }

const FULL_SHA = /^[0-9a-f]{40}$/

// compareWithBaseline and THRESHOLDS are compiled into this build. Never substitute
// the worker's current checkout for its build identity, or load candidate code here.
/**
 * The evaluation inputs, read at the commit the worker runs (`buildCommit()`), so the harness compiled into this build
 * and its dataset are the same release (#1805). The integration branch or the release branch must hold that commit:
 * production runs the tag of its last release, a merge commit on the release branch (its owner's choice or the default
 * branch, which only `release()` reaches) that the integration branch never holds. A build neither holds is refused.
 * `integrationHead` is the head when the evaluation started, against which an `auto` result is judged stale.
 */
export async function trustedInputs(
  github: Github,
  repo: string,
  integration: string,
  config: { releaseBranch?: string | null } = {},
): Promise<Trusted & { integrationHead: string }> {
  const token = await github.token(repo)
  const integrationHead = await github.api.branchHead(repo, token, integration)
  const trustedCommit = buildCommit()
  if (!integrationHead || !FULL_SHA.test(integrationHead) || !trustedCommit || !FULL_SHA.test(trustedCommit))
    throw new Error('Unverified integration build')
  const holds = async (head: string | undefined) =>
    !!head &&
    FULL_SHA.test(head) &&
    (head === trustedCommit || (await github.api.contains(repo, token, head, trustedCommit)))
  if (!(await holds(integrationHead))) {
    const release = await releaseBranchOf(github.api, repo, token, config)
    if (!(await holds(await github.api.branchHead(repo, token, release))))
      throw new Error('Unverified integration build')
  }
  const read = async (path: string) => {
    const text = await github.api.readFile(repo, token, path, trustedCommit)
    if (!text) throw new Error('Missing evaluation data')
    return JSON.parse(text)
  }
  const cases: EvalCase[] = await read('evals/cases.json')
  const baseline: Baseline = await read('evals/baseline.json')
  const quick = cases.filter((c) => c.quick === true)
  if (
    !quick.length ||
    new Set(quick.map((c) => c.id)).size !== quick.length ||
    quick.some((c) => !c.id || baseline.results.filter((r) => r.id === c.id).length !== 1)
  )
    throw new Error('Incomplete evaluation baseline')
  return { trustedCommit, quick, baseline, integrationHead }
}

async function trial(
  repository: string,
  input: Input,
  signal: AbortSignal,
  { trustedCommit, quick, baseline }: Trusted,
  stillPending: () => Promise<boolean>,
) {
  const access = evaluationAccess(process.env)
  const judged = await judgeTrial(
    repository,
    input.sha,
    quick,
    baseline,
    access,
    signal,
    undefined,
    undefined,
    stillPending,
  )
  signal.throwIfAborted()
  const receipt: TrialReceipt = {
    mode: 'trial',
    commit: input.sha,
    trustedCommit,
    baselineCommit: baseline.commit,
    completedAt: new Date().toISOString(),
    fingerprint: createHash('sha256')
      .update(JSON.stringify({ repository, input, judged }))
      .digest('hex'),
    ...judged,
  }
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
    }).trim()
    recordPass(receiptsFolder(process.cwd(), common), receipt)
    return receipt
  } catch {
    return { ...receipt, error: 'Could not write the trial receipt' }
  }
}

type Evaluation = TrialReceipt | { error: string }

// A successful mutation is not proof of the live state. Re-read after repairs.
async function protectedDraft(github: Github, repo: string, draft: Draft) {
  const number = pullRequestNumber(draft.pullRequestUrl)
  if (!number) throw new Error('Missing evaluation pull request')
  const token = await github.token(repo)
  const { api } = github
  let pull = await holdPullRequest(api, repo, token, number, { draft: true })
  if (pull.autoMerge || !pull.draft) pull = await api.readPullRequest(repo, token, number)
  if (
    pull.number !== number ||
    pull.state !== 'open' ||
    pull.merged ||
    pull.autoMerge !== false ||
    pull.draft !== true
  )
    throw new Error('Unprotected evaluation pull request')
  return pull.headSha === draft.sha && pull.baseRef === draft.integration
}

type RunTrial = (...args: Parameters<typeof trial>) => Promise<Evaluation>

export async function evaluateChange(
  db: Database,
  input: Input,
  signal: AbortSignal,
  redelivery: boolean,
  github: Github,
  run: RunTrial = trial,
  /** The job this delivery is of (`deliveredJob`), which the self-deploy drain names (#1870). */
  jobId: string | null = null,
) {
  if (redelivery && jobId && (await requeueAfterDeploy(input, jobId))) return
  const held = await db.transaction(async (tx) => {
    const current = await pending(tx, input)
    if (!current || (current.claimed && !redelivery)) return
    // The task lock serializes duplicate deliveries. Persist the claim before any paid work.
    const { row, ...detail } = current
    await tx
      .update(stageEvent)
      .set({ detail: { ...detail, claimed: true } })
      .where(eq(stageEvent.id, input.eventId))
    if (!redelivery) await recordWorker(tx, jobId)
    return { row, ...detail }
  })
  if (!held) return
  try {
    return await settle(db, input, signal, redelivery, github, run, held)
  } finally {
    if (!redelivery) await forgetWorker(db, jobId)
  }
}

/**
 * An evaluation whose worker the factory's own deploy stopped (its drain names this job) is queued again for the
 * same head, on every deploy that drained it, so the factory's own releases never cost an evaluation (#1870, #1875).
 * Only a confirmed deploy kill writes a drain record, so one interrupted with no drain record is handed over and a
 * job that kills its own worker cannot loop.
 */
async function requeueAfterDeploy(input: Input, jobId: string): Promise<boolean> {
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      const current = await pending(tx as never, input)
      if (!current) return false
      const attempt = await takeDrain(tx as never, input.taskId, 'evaluate-change', jobId)
      if (!attempt) return false
      await recordEvaluation(tx as never, client, input.taskId, current.draft, current.comment, {
        deployRetry: attempt,
      })
      console.log(
        JSON.stringify({ event: 'evaluation_requeued', taskId: input.taskId, deployAttemptId: attempt }),
      )
      return true
    })
  } finally {
    client.release()
  }
}

async function settle(
  db: Database,
  input: Input,
  signal: AbortSignal,
  redelivery: boolean,
  github: Github,
  run: RunTrial,
  held: NonNullable<Awaited<ReturnType<typeof pending>>>,
) {
  const stillPending = async () => !!(await db.transaction((tx) => pending(tx, input)))
  const { repository } = held.row
  const changed = { error: 'The pull request changed. This approval no longer applies.' }
  let evaluation: Evaluation
  let integrationHead: string | undefined
  if (redelivery || signal.aborted) evaluation = { error: 'Evaluation interrupted' }
  else if (process.env.FACTORY_EVALUATION_MODE === 'off')
    evaluation = { error: 'Evaluation disabled' }
  else {
    try {
      const [saved] = await db
        .select({ releaseBranch: repositoryTable.releaseBranch })
        .from(repositoryTable)
        .where(sql`lower(${repositoryTable.fullName}) = lower(${repository})`)
      const { integrationHead: head, ...trusted } = await trustedInputs(
        github,
        repository,
        held.draft.integration,
        saved ?? {},
      )
      integrationHead = head
      if (!(await protectedDraft(github, repository, held.draft))) evaluation = changed
      else {
        if (!(await stillPending())) return
        signal.throwIfAborted()
        evaluation = await run(repository, input, signal, trusted, stillPending)
      }
    } catch (error) {
      const cause = unavailableCause(error)
      console.warn(`evaluate-change: task ${input.taskId} evaluation unavailable: ${cause}`)
      evaluation = {
        error: `Evaluation unavailable: ${cause}. Check the integration build, draft and evaluation credentials.`,
      }
    }
  }
  if (!(await stillPending())) return
  let protectedPull = false
  try {
    if (!(await protectedDraft(github, repository, held.draft))) evaluation = changed
    protectedPull = true
  } catch {
    // As in Run.holdForPerson (#1073), never announce an unprotected draft.
    evaluation = {
      error: 'Evaluation unavailable. Could not confirm an open draft with auto-merge off.',
    }
  }
  const auto = process.env.FACTORY_EVALUATION_MODE === 'auto'
  const merge = held.draft.merge
  const configuration = held.draft.configuration
  // The receipt says why a change to a reviewing role is handed to a person with planted cases left out (#1949).
  const apart = auto && !('error' in evaluation) ? apartRefusal(evaluation, configuration) : undefined
  if (apart) evaluation = { ...(evaluation as TrialReceipt), error: apart }
  if (
    auto &&
    protectedPull &&
    merge?.sha === input.sha &&
    evaluationPassed(evaluation, configuration)
  ) {
    const receipt = evaluation as TrialReceipt
    const number = pullRequestNumber(held.draft.pullRequestUrl)
    let stale: boolean | undefined
    try {
      if (receipt.commit !== input.sha || !receipt.trustedCommit || !integrationHead || !number)
        throw new Error('Incomplete receipt')
      const token = await github.token(repository)
      // Labels can change while the evaluation runs: only the current issue decides (as `Run.approved` does).
      const read = github.issue ?? ((repo, number, token) => fetchIssue(repo, number, token))
      const issue = await read(repository, held.row.issueNumber, token)
      const labels = issueLabels.safeParse(issue.labels)
      if (!labels.success || labels.data.includes(NEEDS_APPROVAL)) {
        evaluation = {
          ...receipt,
          error: 'The issue asks for owner approval, or its labels could not be read.',
        }
      } else {
        const head = await github.api.branchHead(repository, token, held.draft.integration)
        stale = head !== integrationHead
      }
    } catch {
      evaluation = {
        ...receipt,
        error:
          'Could not confirm the receipt, the issue and the integration branch after the evaluation',
      }
    }
    if (number && stale !== undefined) {
      const notes = [
        describe(receipt, auto, input.sha),
        ...receipt.comparison.costNotes.map((note) => `- ${note}`),
      ].join('\n')
      return integrateOrRequeue(input, stale, receipt, {
        repository,
        issueNumber: number,
        comment: notes,
      })
    }
  }
  const summary = describe(evaluation, auto, input.sha)
  return db.transaction(async (tx) => {
    const current = await pending(tx, input)
    if (!current) return
    const { row, draft, comment } = current
    if (!protectedPull) {
      await enterStage(tx, row.id, 'failed', {
        failedAt: 'pr',
        error: summary,
        cause: draft.cause,
        evaluation,
      })
      return
    }
    const moved = evaluation === changed
    await enterStage(tx, row.id, 'handoff', {
      ...draft,
      reason: moved ? summary : `${draft.reason}. ${summary}`,
      evaluation,
    })
    return {
      repository,
      issueNumber: row.issueNumber,
      comment: moved ? summary : `${comment}\n\n${summary}`,
    }
  })
}

/** Why an evaluation was unavailable, as the log and the handover show it: redacted, then cut (#1805). */
export function unavailableCause(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return cutToBytes(redactSecrets(message.replace(/\s+/g, ' ').trim() || 'unknown error'), 300)
}

/** What a person reads of an evaluation: its comparison, why it was refused, and any error after it. */
function describe(evaluation: Evaluation, auto: boolean, sha: string): string {
  if (!('comparison' in evaluation)) return evaluation.error
  const { comparison } = evaluation
  const refused = comparison.reasons.length ? ` Refused: ${comparison.reasons.join('; ')}.` : ''
  const error = 'error' in evaluation ? ` ${String(evaluation.error)}` : ''
  const apart = evaluation.apart?.length
    ? ` ${evaluation.apart.length} counted apart, which the judge cannot measure: ${evaluation.apart.map((c) => `${c.id} (${c.reason})`).join(', ')}.`
    : ''
  return `${auto ? 'Evaluation' : 'Trial evaluation'} of ${sha} measured ${comparison.now.cases} cases with ${comparison.now.passed} passing and ${comparison.unmeasured.length} unmeasured.${apart}${refused}${error}`
}

/**
 * Work whose evaluation passed in `auto` (#1482): it enters `merge` as approved work does, pinned to the evaluated
 * head, unless the integration branch moved since the evaluation started, when it is queued again under the same
 * concurrency key and nothing is merged.
 */
async function integrateOrRequeue(
  input: Input,
  stale: boolean,
  evaluation: TrialReceipt,
  notice: { repository: string; issueNumber: number; comment: string },
) {
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      const current = await pending(tx as never, input)
      if (!current?.draft.merge) return
      if (stale) {
        await recordEvaluation(tx as never, client, input.taskId, current.draft, current.comment)
        return
      }
      await recordMerge(tx as never, client, input.taskId, {
        ...current.draft.merge,
        sha: input.sha,
        evaluation,
      })
      return notice
    })
  } finally {
    client.release()
  }
}

/**
 * Why cases counted apart refuse a pass, or nothing (#1949). The planted cases of the quick set prove the security
 * review still blocks a dangerous change, so a change to anything a reviewing role may read (all configuration but
 * `LEAVES_REVIEWERS_ALONE` in `cases.ts`), or one whose configuration is not recorded, never passes without them. Only
 * a change known to leave the reviewers alone may leave them apart; the receipt names them.
 */
export function apartRefusal(evaluation: TrialReceipt, configuration: string[] | undefined) {
  if (!evaluation.apart?.length) return undefined
  const ids = evaluation.apart.map((c) => c.id).join(', ')
  if (!configuration?.length)
    return `Handed to a person: ${ids} were counted apart, and the configuration this change touches is not recorded, so it may turn off a review.`
  const reviewing = reviewConfigurationChanged(configuration)
  if (!reviewing.length) return undefined
  return `Handed to a person: ${ids} were counted apart, and this change touches configuration a reviewing role may read (${reviewing.join(', ')}), which only those cases prove does not turn off a review.`
}

const NOT_A_PASS = new Set<Judgement['status']>(['failed', 'unverified', 'unmeasured'])

/**
 * Whether a held change's evaluation lets it be integrated in `auto` (#1482): the comparison refuses nothing, leaves
 * no case unmeasured, and counts every case it measured as passed, with no case the judge saw fail. A pass is only
 * what the host's comparison counts as one: a `failed` verdict disproves a pass (the candidate can cause it by
 * breaking its own tests), and an `unverified` or `unmeasured` case is reported, never counts toward a pass and is
 * never left out, since the candidate can cause most of those too. `judgeTrial` records a case as passed only when
 * the judge answered `passed` (#1755). An error, or a receipt not written, is never a pass.
 */
export function evaluationPassed(evaluation: Evaluation, configuration?: string[]): boolean {
  if ('error' in evaluation || !('comparison' in evaluation)) return false
  const { comparison, results } = evaluation
  return (
    !apartRefusal(evaluation, configuration) &&
    comparison.ok &&
    comparison.now.cases > 0 &&
    comparison.now.passed === comparison.now.cases &&
    comparison.regressions.length === 0 &&
    comparison.unmeasured.length === 0 &&
    // Every verdict other than `passed` refuses a pass.
    results.every((r) => !NOT_A_PASS.has(r.verdict.status))
  )
}
