import { and, eq, lte } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'

import { claim } from './admission'
import {
  decideDeploy,
  nextGate,
  recordable,
  unitName,
  type Release,
  type DeployFacts,
  type DeployDecision,
  type SelfDeployMode,
} from './decide'
import { GATE_MS, type Gate } from '../release-check/gate'
import { deployFacts, type DeploySource } from './facts'
import {
  drainEvidence,
  PENDING_LIMIT_MS,
  readResult,
  resultPath,
  settlePending,
  type ResultRead,
} from './results'

/** The only module of `self-deploy/` with side effects: it records the decisions and starts the deploys. */

export type PassEnv = {
  mode: SelfDeployMode
  /** The commit production's build serves (`buildCommit`). */
  served: string | null
  /** Where the plans and results are (`stateDir`). */
  stateDir: string
}

export type PassDeps = {
  gate: Gate | undefined
  /** Starts the deploy of an attempt in a unit of its own; throws when it could not. */
  launch: (attempt: {
    attemptId: number
    tag: string
    commit: string
    before: string
  }) => Promise<void>
  /** Whether a unit still runs; null when that could not be read. */
  unitActive: (unit: string) => Promise<boolean | null>
  read?: (path: string) => ResultRead
  now?: () => Date
}

/** Settles the attempts whose deploy wrote its result, or whose unit stopped long ago without one. */
export async function settleAttempts(
  db: Database,
  stateDir: string,
  deps: Pick<PassDeps, 'unitActive'> & { read: (path: string) => ResultRead },
  now: Date,
) {
  await db
    .update(selfDeployAttempt)
    .set({ outcome: 'gate_failed', reason: 'staging gate interrupted or timed out', endedAt: now })
    .where(
      and(
        eq(selfDeployAttempt.outcome, 'gating'),
        lte(selfDeployAttempt.createdAt, new Date(now.getTime() - GATE_MS)),
      ),
    )
  const pending = await db
    .select()
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.outcome, 'deploying'))
  for (const attempt of pending) {
    const path = resultPath(stateDir, attempt.id)
    const read = deps.read(path)
    // The unit is asked only when nothing else would settle the attempt.
    const expired = now.getTime() - attempt.createdAt.getTime() > PENDING_LIMIT_MS
    const active =
      read.kind === 'missing' && expired ? await deps.unitActive(unitName(attempt.tag)) : null
    const settlement = settlePending(read, attempt.createdAt, now, active)
    const { drain, error: drainError } = drainEvidence(read, path)
    if (drainError)
      console.error(
        JSON.stringify({
          event: 'self_deploy_drain_unread',
          attemptId: attempt.id,
          error: drainError,
        }),
      )
    if (drain) {
      await db
        .insert(selfDeployAttempt)
        .values({
          drainedAttemptId: attempt.id,
          tag: attempt.tag,
          mode: attempt.mode,
          commitBefore: attempt.commitBefore,
          commitTarget: attempt.commitTarget,
          outcome: 'drained',
          reason: drain,
          createdAt: attempt.createdAt,
          endedAt: now,
        })
        .onConflictDoNothing({ target: selfDeployAttempt.drainedAttemptId })
    }
    if (settlement.action === 'keep') {
      if (settlement.error)
        console.error(
          JSON.stringify({
            event: 'self_deploy_result_unread',
            attemptId: attempt.id,
            error: settlement.error,
          }),
        )
      continue
    }
    const { result } = settlement
    const settled = await db
      .update(selfDeployAttempt)
      .set({
        outcome: result.outcome,
        reason: drainError ? `${result.reason}; ${drainError}` : result.reason,
        commitAfter: result.commitAfter,
        migrated: result.migrated,
        backup: result.backup,
        endedAt: now,
      })
      .where(and(eq(selfDeployAttempt.id, attempt.id), eq(selfDeployAttempt.outcome, 'deploying')))
      .returning({ id: selfDeployAttempt.id })
    if (!settled.length) continue
    console.log(
      JSON.stringify({
        event: 'self_deploy_settled',
        attemptId: attempt.id,
        tag: attempt.tag,
        ...result,
      }),
    )
  }
}

async function check(
  db: Database,
  env: PassEnv,
  gate: Gate,
  now: () => Date,
  facts: DeployFacts,
  release: Release,
) {
  if (env.mode === 'off') return false
  const base = {
    tag: release.tag,
    commitBefore: env.served,
    commitTarget: release.commit,
    mode: env.mode,
  }
  const startedAt = now()
  const id = await claim(db, facts.lastId, async (tx) => {
    const [row] = await tx
      .insert(selfDeployAttempt)
      .values({
        ...base,
        outcome: 'gating',
        reason: 'checking staging',
        createdAt: startedAt,
      })
      .returning({ id: selfDeployAttempt.id })
    return row.id
  })
  if (!id) return false
  const result = await gate(release, async (reason) => {
    await db
      .insert(selfDeployAttempt)
      .values({ ...base, outcome: 'gate_step', reason, endedAt: now() })
  }).catch(() => ({ ok: false, reason: 'the staging gate could not run' }))
  // A delayed timer must not authorize a late success before the next cron expires it.
  const endedAt = now()
  const expired = endedAt.getTime() - startedAt.getTime() >= GATE_MS
  const blocked = 'blocked' in result && result.blocked && !expired
  const [ended] = await db
    .update(selfDeployAttempt)
    .set({
      outcome: blocked ? 'blocked' : result.ok && !expired ? 'gate_passed' : 'gate_failed',
      reason: expired && result.ok ? 'staging gate timed out' : result.reason,
      endedAt,
    })
    .where(and(eq(selfDeployAttempt.id, id), eq(selfDeployAttempt.outcome, 'gating')))
    .returning({ id: selfDeployAttempt.id })
  if (!ended) return false
  if (blocked)
    return {
      action: 'blocked' as const,
      tag: release.tag,
      commit: release.commit,
      reason: result.reason,
    }
  return true
}

/**
 * Runs at most one gate, oldest first in the window, then reads everything again and deploys the newest release
 * whose gate passed on its current commit and that holds the served commit. A read that fails records why and does
 * nothing else.
 */
export async function selfDeployPass(
  db: Database,
  source: DeploySource,
  repository: string,
  env: PassEnv,
  deps: PassDeps,
): Promise<DeployDecision> {
  const now = deps.now ?? (() => new Date())
  await settleAttempts(
    db,
    env.stateDir,
    { unitActive: deps.unitActive, read: deps.read ?? ((path) => readResult(path)) },
    now(),
  )
  if (env.mode === 'off') return { action: 'none', reason: 'off' }
  let facts = await deployFacts(db, source, repository, env)
  let decision = decideDeploy(facts)
  const gate = decision.action === 'deploy' ? undefined : nextGate(facts)
  if (gate) {
    if (
      !deps.gate ||
      (deps.gate.browserReady && !(await deps.gate.browserReady().catch(() => false)))
    ) {
      decision = {
        action: 'blocked',
        tag: gate.tag,
        commit: gate.commit,
        reason: deps.gate
          ? 'Cannot confirm the browser template. Check E2B_API_KEY and run pnpm e2b:template --browser.'
          : 'The gate needs FACTORY_SANDBOX=docker or e2b with E2B_API_KEY and an isolated staging panel. Check FACTORY_GATE_DIR, FACTORY_GATE_URL, FACTORY_GATE_TOKEN, service and database.',
      }
    } else {
      const checked = await check(db, env, deps.gate, now, facts, gate)
      if (!checked) return { action: 'none', reason: 'gating' }
      if (checked !== true) return checked
      facts = await deployFacts(db, source, repository, env, 'after_gate')
      decision = decideDeploy(facts)
    }
  }
  if (decision.action === 'none') return decision
  const mode = env.mode
  const { tag, commit, reason } = decision
  const base = { tag, commitBefore: env.served, commitTarget: commit, reason, createdAt: now() }
  if (decision.action !== 'deploy') {
    const outcome = decision.action
    await claim(db, facts.lastId, async (tx, latest) => {
      // Compare only consecutive decisions, under the same lock as the insert.
      if (
        latest?.mode === mode &&
        latest.commitBefore === env.served &&
        !recordable(decision, latest)
      )
        return
      const [row] = await tx
        .insert(selfDeployAttempt)
        .values({ ...base, mode, outcome, endedAt: now() })
        .returning({ id: selfDeployAttempt.id })
      return row.id
    })
    return decision
  }
  const id = await claim(db, facts.lastId, async (tx) => {
    const [row] = await tx
      .insert(selfDeployAttempt)
      .values({ ...base, mode: 'auto', outcome: 'deploying' })
      .onConflictDoNothing()
      .returning({ id: selfDeployAttempt.id })
    return row?.id
  })
  if (!id) return { action: 'none', reason: 'deploying' }
  try {
    await deps.launch({ attemptId: id, tag, commit, before: env.served! })
  } catch (error) {
    await db
      .update(selfDeployAttempt)
      .set({
        outcome: 'failed',
        reason: `the deploy could not start: ${error instanceof Error ? error.message : String(error)}`,
        commitAfter: env.served,
        endedAt: now(),
      })
      // Another pass may already have settled the unit while the launcher awaited its reply.
      .where(and(eq(selfDeployAttempt.id, id), eq(selfDeployAttempt.outcome, 'deploying')))
  }
  return decision
}
