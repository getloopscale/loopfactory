import { desc, eq } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'

import { redactSecrets } from '../factory/transcript'
import { StagingReadError } from '../release-check/staging'
import { RateLimited } from '../github/rate-limit'
import { admitDeploy, takePass } from './admission'
import { decideDeploy, unitName, type DeployDecision, type SelfDeployMode } from './decide'
import { deployFacts, type DeploySource } from './facts'
import type { Version } from './tags'
import { readResult, resultPath, settlePending, type ResultRead } from './results'

/** The only module of `self-deploy/` with side effects: it records the decisions and starts the deploys. */

export type PassEnv = {
  mode: SelfDeployMode
  /** The commit production's build serves (`buildCommit`). */
  served: string | null
  servedError?: string
  /** Where the plans and results are (`stateDir`). */
  stateDir: string
}

export type PassDeps = {
  gate: (version: Version) => Promise<void>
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
  const pending = await db
    .select()
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.outcome, 'deploying'))
  for (const attempt of pending) {
    const read = deps.read(resultPath(stateDir, attempt.id))
    // The unit is asked only when nothing else would settle the attempt.
    const active = read.kind === 'missing' ? await deps.unitActive(unitName(attempt.tag)) : null
    const settlement = settlePending(read, attempt.createdAt, now, active)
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
        reason: redactSecrets(result.reason),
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

type Selection = { decision: DeployDecision; id?: number; limited?: RateLimited }

async function select(
  tx: Database,
  source: DeploySource,
  repository: string,
  env: PassEnv,
  deps: PassDeps,
): Promise<Selection> {
  if (!(await takePass(tx))) return { decision: { action: 'none', reason: 'pass running' } }
  const [active] = await tx
    .select({ id: selfDeployAttempt.id })
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.outcome, 'deploying'))
    .limit(1)
  if (active) return { decision: { action: 'none', reason: 'deploying' } }
  const mode = env.mode === 'auto' ? 'auto' : 'trial'
  let decision: DeployDecision
  try {
    decision = decideDeploy(
      await deployFacts(tx, source, repository, env, deps.now?.() ?? new Date()),
    )
  } catch (error) {
    const reason = redactSecrets(error instanceof Error ? error.message : String(error))
    await tx.insert(selfDeployAttempt).values({
      tag: '',
      commitTarget: '',
      commitBefore: env.served,
      mode,
      outcome: 'read_failed',
      reason,
      endedAt: new Date(),
    })
    return {
      decision: { action: 'read_failed', tag: '', commit: '', reason },
      limited: error instanceof RateLimited ? error : undefined,
    }
  }
  if (decision.action === 'none') return { decision }
  const { tag, commit, reason } = decision
  const base = {
    tag,
    commitTarget: commit,
    commitBefore: env.served,
    mode,
    createdAt: deps.now?.() ?? new Date(),
  } as const
  if (decision.action === 'deploy') {
    await admitDeploy(tx)
    const [row] = await tx
      .insert(selfDeployAttempt)
      .values({ ...base, outcome: 'deploying', reason })
      .onConflictDoNothing()
      .returning({ id: selfDeployAttempt.id })
    return row ? { decision, id: row.id } : { decision: { action: 'none', reason: 'deploying' } }
  }
  if (decision.action === 'gate') {
    let failure: string | undefined
    let readFailed = false
    try {
      await deps.gate({ tag, commit })
    } catch (error) {
      readFailed = error instanceof StagingReadError
      failure = redactSecrets(String(error))
    }
    await tx.insert(selfDeployAttempt).values({
      ...base,
      outcome: readFailed ? 'read_failed' : failure === undefined ? 'gate_passed' : 'gate_failed',
      reason: failure ?? 'Migrations, health, owner sign-in, board, task and queue passed',
      endedAt: deps.now?.() ?? new Date(),
    })
    return { decision }
  }
  const [last] = await tx
    .select()
    .from(selfDeployAttempt)
    .orderBy(desc(selfDeployAttempt.id))
    .limit(1)
  if (
    last?.tag !== tag ||
    last.commitTarget !== commit ||
    last.outcome !== decision.action ||
    last.reason !== reason
  )
    await tx
      .insert(selfDeployAttempt)
      .values({ ...base, outcome: decision.action, reason, endedAt: new Date() })
  return { decision }
}

export async function selfDeployPass(
  db: Database,
  source: DeploySource,
  repository: string,
  env: PassEnv,
  deps: PassDeps,
): Promise<DeployDecision> {
  await settleAttempts(
    db,
    env.stateDir,
    { unitActive: deps.unitActive, read: deps.read ?? readResult },
    deps.now?.() ?? new Date(),
  )
  if (env.mode === 'off') return { action: 'none', reason: 'off' }
  const { decision, id, limited } = await db.transaction((tx) =>
    select(tx as unknown as Database, source, repository, env, deps),
  )
  // Commit the failure before returning control to GitHub's rate gate.
  if (limited) throw limited
  if (decision.action !== 'deploy' || id === undefined) return decision
  try {
    await deps.launch({
      attemptId: id,
      tag: decision.tag,
      commit: decision.commit,
      before: env.served!,
    })
  } catch (error) {
    await db
      .update(selfDeployAttempt)
      .set({
        outcome: 'failed',
        reason: redactSecrets(
          'the deploy could not start: ' + (error instanceof Error ? error.message : String(error)),
        ),
        commitAfter: env.served,
        endedAt: new Date(),
      })
      .where(eq(selfDeployAttempt.id, id))
  }
  return decision
}
