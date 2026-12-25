import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { desc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { stageEvent, task } from '../db/schema'
import { buildCommit, headCommit } from '../factory/build-identity'
import { jobBackend } from '../factory/job-backend'
import { refuseUnlessRunMayRecord } from '../factory/stages'
import { outcome } from '../factory/transitions'
import { evaluationAccess, runCandidate, type EvaluationAccess } from './candidate-sandbox'
import type { EvalCase } from './cases'
import { recordPass, receiptsFolder, type TrialReceipt } from './check-receipt'
import { compareWithBaseline, THRESHOLDS, type Baseline, type CaseResult } from './compare'
import { judgeCase, type Judgement } from './judge-case'

type Input = { taskId: number; eventId: number; sha: string }
type Draft = {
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
    draft: Draft
    comment: string
  } | null
  if (!detail?.pendingEvaluation || detail.draft.sha !== input.sha) return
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
) {
  const results: TrialReceipt['results'] = []
  const measured: CaseResult[] = []
  for (const c of cases) {
    signal.throwIfAborted()
    const start = Date.now()
    let verdict: Judgement
    try {
      const { delivery } = await run(access, repository, sha, c, signal)
      signal.throwIfAborted()
      verdict = await judge(
        { sandbox: access.sandbox, signal, evaluationReadToken: access.github },
        c,
        delivery,
      )
    } catch {
      signal.throwIfAborted()
      verdict = { status: 'unmeasured', reason: 'Could not obtain or judge the delivery' }
    }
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

async function trial(repository: string, input: Input, signal: AbortSignal) {
  const access = evaluationAccess(process.env)
  const cases: EvalCase[] = JSON.parse(readFileSync('evals/cases.json', 'utf8'))
  const baseline: Baseline = JSON.parse(readFileSync('evals/baseline.json', 'utf8'))
  const trustedCommit = buildCommit() ?? headCommit()
  const quick = cases.filter((c) => c.quick)
  const judged = await judgeTrial(repository, input.sha, quick, baseline, access, signal)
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
export async function evaluateChange(
  db: Database,
  input: Input,
  signal: AbortSignal,
  redelivery: boolean,
  run: (repository: string, input: Input, signal: AbortSignal) => Promise<Evaluation> = trial,
) {
  const held = await db.transaction((tx) => pending(tx, input))
  if (!held) return
  let evaluation: Evaluation
  if (redelivery || signal.aborted) evaluation = { error: 'Evaluation interrupted' }
  else if (process.env.FACTORY_EVALUATION_MODE === 'off')
    evaluation = { error: 'Evaluation disabled' }
  else {
    try {
      evaluation = await run(held.row.repository, input, signal)
    } catch {
      evaluation = {
        error: 'Evaluation unavailable. Check the dedicated evaluation credentials and sandbox.',
      }
    }
  }
  const summary =
    'comparison' in evaluation
      ? `Trial evaluation measured ${evaluation.comparison.now.cases} cases with ${evaluation.comparison.now.passed} passing and ${evaluation.comparison.unmeasured.length} unmeasured.`
      : evaluation.error
  return db.transaction(async (tx) => {
    const current = await pending(tx, input)
    if (!current) return
    const { row, draft, comment } = current
    await tx.update(task).set({ stage: 'handoff' }).where(eq(task.id, row.id))
    await tx
      .insert(stageEvent)
      .values({
        taskId: row.id,
        stage: 'handoff',
        detail: { ...draft, reason: `${draft.reason}. ${summary}`, evaluation },
      })
    return {
      repository: row.repository,
      issueNumber: row.issueNumber,
      comment: `${comment}\n\n${summary}`,
    }
  })
}
