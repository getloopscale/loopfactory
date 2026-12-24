import { desc, eq, sql } from 'drizzle-orm'
import { stageEvent, task } from '../db/schema'
import type { Evaluation } from '../evals/evaluation'
import { createGithubApi } from '../github/pulls'
import { evaluationDraft } from './approval-handoff'
import { holdPullRequest, pullRequestNumber } from './pull-request-hold'
import { itemRef } from './item-ref'
import { deliverPreRelease, describeDelivery } from './integration'
import { integrationBranch } from './branches'
import { HELD_FOR_A_PERSON } from './failure-reasons'
import { enterMerge, queueApproval, type MergeDetail, type PendingEvaluation } from './merge-task'
import { loadRepoConfig } from './repo-config'
import type { RunTaskDeps } from './run-types'
import { outcome } from './transitions'

export function evaluationMode(env: NodeJS.ProcessEnv): 'auto' | 'trial' | 'off' {
  const mode = env.FACTORY_EVALUATION_MODE
  return mode === 'auto' || mode === 'off' ? mode : 'trial'
}

type Input = { taskId: number; sha: string; eventId: number }
type Approval = {
  work: MergeDetail
  evaluation: PendingEvaluation
  refused?: Omit<Evaluation, 'record'>
}

export async function evaluateChange(
  deps: Pick<RunTaskDeps, 'db' | 'github' | 'githubApi' | 'evaluationMode'>,
  input: Input,
  run: (repo: string, approval: Approval) => Promise<Evaluation>,
  signal?: AbortSignal,
  attempt = 1,
) {
  const { taskId, sha, eventId } = input
  const { db } = deps
  async function current(tx: Pick<typeof db, 'select'>) {
    const [row] = await tx.select().from(task).where(eq(task.id, taskId))
    if (!row || outcome(row, 'evaluation_due').kind !== 'action' || row.headSha !== sha) return
    const [event] = await tx
      .select()
      .from(stageEvent)
      .where(eq(stageEvent.taskId, taskId))
      .orderBy(desc(stageEvent.id))
      .limit(1)
    const pending = event?.detail as Approval | undefined
    if (event?.id !== eventId || !pending?.evaluation || pending.work?.sha !== sha) return
    return { row, pending }
  }
  const found = await current(db)
  if (!found) return
  const { row, pending } = found
  const { evaluation, work } = pending
  const mode = deps.evaluationMode ?? evaluationMode(process.env)
  // Only the original attempt may pass. Recovery can only finish a handover.
  const lease = await db.execute<{ id: string; lease_token: string }>(sql`
    select id, lease_token from loopzero_jobs where name='evaluate-change'
    and idempotency_key=${'evaluate-' + eventId} and input=${JSON.stringify(input)}::jsonb
    and attempts=${attempt} and locked_until>clock_timestamp() and failed_at is null and completed_at is null`)
  const owner = lease.rows[0]
  const recovery = attempt > 1
  // LoopZero can still acknowledge an expired token until another worker claims it.
  // A failed first attempt leaves the saved refusal available for redelivery.
  if (!recovery && signal && !owner) throw new Error('Evaluation lease lost')
  const api = deps.githubApi ?? createGithubApi()
  const base = evaluation.integration
  let result: Evaluation = { reasons: ['Evaluation is off'], costNotes: [] }
  if (pending.refused) result = pending.refused
  else if (recovery) result = { reasons: ['The evaluation worker stopped'], costNotes: [] }
  else if (mode !== 'off') {
    signal?.throwIfAborted()
    try {
      result = await run(row.repository, pending)
    } catch {
      result = { reasons: ['The evaluation could not start or complete'], costNotes: [] }
    }
  }
  const latest = await current(db)
  if (!latest) return
  if (!recovery && !pending.refused && latest.pending.refused) return
  if (result.comparison) {
    result.reasons = [...new Set([...result.reasons, ...result.comparison.reasons])]
    if (!result.comparison.ok && !result.reasons.length)
      result.reasons.push('The baseline comparison refused the evaluation')
  }
  const automatic = mode === 'auto' && evaluation.mode === 'auto'
  if (automatic && !pending.refused && !result.record && !result.reasons.length)
    result.reasons.push('No complete pass was available')
  if (automatic && result.record && !result.reasons.length) {
    if (!owner) throw new Error('Evaluation lease lost')
    try {
      signal?.throwIfAborted()
      const { token } = await deps.github.installationToken(row.repository)
      const head = await api.branchHead(row.repository, token, work.branch)
      const integrated = await api.branchHead(row.repository, token, base)
      const currentBase = integrationBranch(await loadRepoConfig(db, row.repository))
      if (currentBase === base && head === sha && integrated) {
        signal?.throwIfAborted()
        const approval = { eventId, record: result.record, owner, signal }
        if (integrated !== evaluation.base) {
          const url = latest.row.pullRequestUrl
          if (url) {
            const number = pullRequestNumber(url)
            if (!number) throw new Error('Invalid evaluated pull request URL')
            if (!(await current(db))) return
            signal?.throwIfAborted()
            await holdPullRequest(api, row.repository, token, number, { draft: true })
          }
          await queueApproval(taskId, work, { ...evaluation, base: integrated }, approval)
          return
        }
        await enterMerge(
          taskId,
          {
            ...work,
            evaluated: evaluation,
            evaluationReport: report(result),
            evaluationEvidence: {
              ...result.comparison,
              cases: result.cases,
              costNotes: result.costNotes,
            },
          },
          approval,
        )
        return
      }
      result.reasons.push('The work or integration branch moved')
    } catch {
      result.reasons.push(
        signal?.aborted
          ? 'Evaluation lease lost'
          : 'Could not verify or record the evaluation pass',
      )
    }
  }
  // The job may lose its lease during publication. Its next delivery must
  // resume this handover, even if the worker that judged the branch is gone.
  let url = latest.row.pullRequestUrl
  if (!pending.refused) {
    const saved = await db.transaction(async (tx) => {
      await tx.select({ id: task.id }).from(task).where(eq(task.id, taskId)).for('update')
      const active = await current(tx)
      if (!active) return
      url = active.row.pullRequestUrl
      // The first worker can finish saving its evidence after recovery read the event.
      if (active.pending.refused) return recovery ? active.pending.refused : undefined
      const { reasons, cases, comparison, costNotes } = result
      await tx
        .update(stageEvent)
        .set({ detail: { ...pending, refused: { reasons, cases, comparison, costNotes } } })
        .where(eq(stageEvent.id, eventId))
      return result
    })
    if (!saved) return
    result = saved
  }
  const reason =
    HELD_FOR_A_PERSON + ' — ' + (automatic ? '' : 'Manual review required. ') + report(result)
  let held = false
  let publicationError: string | undefined
  let delivery: ReturnType<typeof describeDelivery> = {
    preReleaseError: 'No draft could be published',
  }
  try {
    signal?.throwIfAborted()
    if (recovery && !owner) throw new Error('Evaluation lease lost')
    const target = integrationBranch(await loadRepoConfig(db, row.repository))
    const { token } = await deps.github.installationToken(row.repository)
    const draft = await evaluationDraft(api, token, row, target, work, reason, async (opened) => {
      url = opened
      await db.transaction(async (tx) => {
        await tx.select({ id: task.id }).from(task).where(eq(task.id, taskId)).for('update')
        if (!(await current(tx))) throw new Error('Evaluation replaced')
        await tx.update(task).set({ pullRequestUrl: opened }).where(eq(task.id, taskId))
      })
      signal?.throwIfAborted()
    })
    held = true
    publicationError = draft.publicationError
    if (!(await current(db))) return
    signal?.throwIfAborted()
    delivery = describeDelivery(
      await deliverPreRelease(
        { db, api },
        {
          taskId,
          repository: row.repository,
          token,
          issueNumber: row.issueNumber,
          item: itemRef(row),
          title: work.issueTitle,
          sha,
          pullRequestUrl: draft.url,
          attempts: work.attempts,
          costUsd: work.costUsd,
          agentSummary: work.agentSummary,
        },
      ),
    )
  } catch {
    publicationError = 'Could not publish the evaluation handover or pre-release'
    delivery = { preReleaseError: publicationError }
  }
  if (!recovery) signal?.throwIfAborted()
  await db.transaction(async (tx) => {
    await tx.select({ id: task.id }).from(task).where(eq(task.id, taskId)).for('update')
    const active = await current(tx)
    if (!active) return
    // A previous delivery may have learned the URL while this one was publishing.
    url ??= active.row.pullRequestUrl
    if (url && !held) {
      // The queue must retry the handover even if GitHub's error is non-retryable.
      if (!recovery) throw new Error('Could not secure the evaluation pull request')
      publicationError =
        'The pull request could not be secured. Check auto-merge and draft status immediately.'
    }
    const detail = {
      branch: work.branch,
      sha,
      cause: 'agent_configuration',
      publicationError,
      ...delivery,
      reason: publicationError ? reason + '\n\n' + publicationError : reason,
      pullRequestUrl: url,
      attempts: work.attempts,
      costUsd: work.costUsd,
      change: work.change,
      risk: work.risk,
      comparison: {
        ...result.comparison,
        ok: result.reasons.length === 0,
        reasons: result.reasons,
        costNotes: result.costNotes,
        cases: result.cases,
      },
    }
    await tx.insert(stageEvent).values({ taskId, stage: 'handoff', detail })
    await tx.update(task).set({ stage: 'handoff', pullRequestUrl: url }).where(eq(task.id, taskId))
  })
}

function report(result: Evaluation) {
  const compared = result.comparison
  const summary = compared
    ? [
        `Baseline ${compared.before.passed}/${compared.before.cases} passed. Evaluation ${compared.now.passed}/${compared.now.cases} passed.`,
      ]
    : []
  return [
    'Agent configuration evaluation',
    ...summary,
    ...(result.reasons.length ? result.reasons : ['Passed the quick set and readiness checks']),
    ...(result.cases ?? []).map((c) => c.id + ' — ' + c.reason),
    ...result.costNotes,
  ].join('\n\n')
}
