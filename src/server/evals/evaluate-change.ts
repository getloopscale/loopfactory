import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { desc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { stageEvent, task } from '../db/schema'
import { buildCommit } from '../factory/build-identity'
import { jobBackend } from '../factory/job-backend'
import { holdPullRequest, pullRequestNumber, type HoldApi } from '../factory/pull-request-hold'
import type { GithubApi } from '../github/pulls'
import { enterStage, refuseUnlessRunMayRecord } from '../factory/stages'
import { outcome } from '../factory/transitions'
import { evaluationAccess, runCandidate, type EvaluationAccess } from './candidate-sandbox'
import type { EvalCase } from './cases'
import { recordPass, receiptsFolder, type TrialReceipt } from './check-receipt'
import { compareWithBaseline, THRESHOLDS, type Baseline, type CaseResult } from './compare'
import { judgeCase, type Judgement } from './judge-case'

type Input = { taskId: number; eventId: number; sha: string }
type Draft = {
  integration: string
  sha: string
  pullRequestUrl: string
  reason: string
  cause: 'agent_configuration'
} & Record<string, unknown>

export async function queueEvaluation(taskId: number, draft: Draft, comment: string) {
  const client = await getPool().connect()
  try {
    return await drizzle(client, { schema }).transaction(async (tx) => {
      await refuseUnlessRunMayRecord(tx as never, taskId)
      const [event] = await tx
        .insert(stageEvent)
        .values({ taskId, stage: 'pr', detail: { pendingEvaluation: true, draft, comment } })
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
    })
  } finally {
    client.release()
  }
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
  for (const c of cases) {
    signal.throwIfAborted()
    if (!(await stillPending())) throw new Error('Approval superseded')
    const start = Date.now()
    const candidate = await run(access, repository, sha, c, signal).catch(() => undefined)
    signal.throwIfAborted()
    if (!(await stillPending())) throw new Error('Approval superseded')
    const unavailable: Judgement = {
      status: 'unmeasured',
      reason: 'Could not obtain or judge the delivery',
    }
    const verdict = candidate
      ? await judge(
          { sandbox: access.sandbox, signal, evaluationReadToken: access.github },
          c,
          candidate.delivery,
        ).catch(() => unavailable)
      : unavailable
    signal.throwIfAborted()
    results.push({ id: c.id, verdict })
    // The current judge can disprove a pass, but cannot attest a clean report.
    measured.push({
      id: c.id,
      passed: false,
      reason: verdict.status,
      ...(verdict.status === 'failed' ? {} : { cause: 'environment' as const }),
      durationMs: Date.now() - start,
      costUsd: 0,
      costComplete: false,
      attempts: 0,
      reviewRounds: 0,
    })
  }
  return { results, comparison: compareWithBaseline(measured, baseline, THRESHOLDS) }
}

type Github = {
  api: HoldApi & Pick<GithubApi, 'branchHead' | 'readFile'>
  token: (repo: string) => Promise<string>
}

type Trusted = { trustedCommit: string; quick: EvalCase[]; baseline: Baseline }

// compareWithBaseline and THRESHOLDS are compiled into this build. Never substitute
// the worker's current checkout for its build identity, or load candidate code here.
async function trustedInputs(github: Github, repo: string, integration: string): Promise<Trusted> {
  const token = await github.token(repo)
  const trustedCommit = await github.api.branchHead(repo, token, integration)
  if (!trustedCommit || !/^[0-9a-f]{40}$/.test(trustedCommit) || trustedCommit !== buildCommit())
    throw new Error('Unverified integration build')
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
  return { trustedCommit, quick, baseline }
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
) {
  const held = await db.transaction(async (tx) => {
    const current = await pending(tx, input)
    if (!current || (current.claimed && !redelivery)) return
    // The task lock serializes duplicate deliveries. Persist the claim before any paid work.
    const { row, ...detail } = current
    await tx
      .update(stageEvent)
      .set({ detail: { ...detail, claimed: true } })
      .where(eq(stageEvent.id, input.eventId))
    return { row, ...detail }
  })
  if (!held) return
  const stillPending = async () => !!(await db.transaction((tx) => pending(tx, input)))
  const { repository } = held.row
  const changed = { error: 'The pull request changed. This approval no longer applies.' }
  let evaluation: Evaluation
  if (redelivery || signal.aborted) evaluation = { error: 'Evaluation interrupted' }
  else if (process.env.FACTORY_EVALUATION_MODE === 'off')
    evaluation = { error: 'Evaluation disabled' }
  else {
    try {
      const trusted = await trustedInputs(github, repository, held.draft.integration)
      if (!(await protectedDraft(github, repository, held.draft))) evaluation = changed
      else {
        if (!(await stillPending())) return
        signal.throwIfAborted()
        evaluation = await run(repository, input, signal, trusted, stillPending)
      }
    } catch {
      evaluation = {
        error:
          'Evaluation unavailable. Check the integration build, draft and evaluation credentials.',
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
  const summary =
    'comparison' in evaluation
      ? `Trial evaluation of ${input.sha} measured ${evaluation.comparison.now.cases} cases with ${evaluation.comparison.now.passed} passing and ${evaluation.comparison.unmeasured.length} unmeasured.`
      : evaluation.error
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
