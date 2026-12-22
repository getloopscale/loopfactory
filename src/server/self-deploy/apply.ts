import { eq } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'

import { decideDeploy, recordable, type DeployDecision, type SelfDeployMode } from './decide'
import { deployFacts, newestAttempt, type DeploySource } from './facts'
import { readResult, resultPath, settlePending, type ResultRead } from './results'

/** The only module of `self-deploy/` with side effects: it records the decisions and starts the deploys. */

export type PassEnv = {
  mode: SelfDeployMode
  /** The commit production's build serves (`buildCommit`). */
  served: string | null
  /** Where the plans and results are (`stateDir`). */
  stateDir: string
}

export type PassDeps = {
  /** Starts the deploy of an attempt in a unit of its own; throws when it could not. */
  launch: (attempt: {
    attemptId: number
    tag: string
    commit: string
    before: string
  }) => Promise<void>
  read?: (path: string) => ResultRead
  now?: () => Date
}

/** Settles the attempts whose deploy wrote its result, or that waited past their limit for one. */
export async function settleAttempts(
  db: Database,
  stateDir: string,
  read: (path: string) => ResultRead,
  now: Date,
) {
  const pending = await db
    .select()
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.outcome, 'deploying'))
  for (const attempt of pending) {
    const settlement = settlePending(read(resultPath(stateDir, attempt.id)), attempt.createdAt, now)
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
    await db
      .update(selfDeployAttempt)
      .set({
        outcome: result.outcome,
        reason: result.reason,
        commitAfter: result.commitAfter,
        migrated: result.migrated,
        backup: result.backup,
        endedAt: now,
      })
      .where(eq(selfDeployAttempt.id, attempt.id))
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

/**
 * One pass: settles what earlier deploys reported, decides over the newest release, records a decision that
 * deployed nothing once (not again while it stays the same) and, in `auto`, starts the deploy.
 */
export async function selfDeployPass(
  db: Database,
  source: DeploySource,
  repository: string,
  env: PassEnv,
  deps: PassDeps,
): Promise<DeployDecision> {
  if (env.mode === 'off') return { action: 'none', reason: 'off' }
  const now = deps.now?.() ?? new Date()
  await settleAttempts(db, env.stateDir, deps.read ?? ((path) => readResult(path)), now)
  const decision = decideDeploy(
    await deployFacts(db, source, repository, { mode: env.mode, served: env.served }),
  )
  if (decision.action === 'none') return decision
  const mode = env.mode
  const base = {
    tag: decision.tag,
    mode,
    commitBefore: env.served,
    commitTarget: decision.commit,
    reason: decision.reason,
  }
  if (decision.action !== 'deploy') {
    const row = recordable(decision, await newestAttempt(db, decision.tag))
    if (row) await db.insert(selfDeployAttempt).values({ ...base, ...row, endedAt: now })
    return decision
  }
  // Only one deploy at a time: the unique index refuses a second `deploying` row.
  const [attempt] = await db
    .insert(selfDeployAttempt)
    .values({ ...base, outcome: 'deploying', createdAt: now })
    .onConflictDoNothing()
    .returning({ id: selfDeployAttempt.id })
  if (!attempt) return { action: 'none', reason: 'deploying' }
  try {
    await deps.launch({
      attemptId: attempt.id,
      tag: decision.tag,
      commit: decision.commit,
      // `decideDeploy` deploys only over a served commit it knows.
      before: env.served!,
    })
  } catch (error) {
    await db
      .update(selfDeployAttempt)
      .set({
        outcome: 'failed',
        reason: `the deploy could not start: ${error instanceof Error ? error.message : String(error)}`,
        commitAfter: env.served,
        endedAt: now,
      })
      .where(eq(selfDeployAttempt.id, attempt.id))
  }
  return decision
}
