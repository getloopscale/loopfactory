import { eq } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'

import { admitDeploy } from './admission'
import {
  decideDeploy,
  decideSkipped,
  recordable,
  unitName,
  type DeployDecision,
  type SelfDeployMode,
} from './decide'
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

type Recorded = Exclude<DeployDecision, { action: 'none' } | { action: 'deploy' }>

/** Records a decision that deployed nothing, unless it repeats the newest row of its tag. */
async function record(db: Database, decision: Recorded, env: PassEnv, now: Date) {
  const row = recordable(decision, await newestAttempt(db, decision.tag))
  if (!row) return
  await db.insert(selfDeployAttempt).values({
    tag: decision.tag,
    mode: env.mode === 'auto' ? 'auto' : 'trial',
    commitBefore: env.served,
    commitTarget: decision.commit,
    ...row,
    endedAt: now,
  })
}

/**
 * One pass: settles what earlier deploys reported, decides over the newest release, records a decision that
 * deployed nothing once (not again while it stays the same) and, in `auto`, admits the deploy under the lock runs
 * take to start (`admitDeploy`) and starts it.
 */
export async function selfDeployPass(
  db: Database,
  source: DeploySource,
  repository: string,
  env: PassEnv,
  deps: PassDeps,
): Promise<DeployDecision> {
  const now = deps.now?.() ?? new Date()
  // Settled whatever the mode: a `deploying` row holds every run's start until it is.
  await settleAttempts(
    db,
    env.stateDir,
    { unitActive: deps.unitActive, read: deps.read ?? ((path) => readResult(path)) },
    now,
  )
  if (env.mode === 'off') return { action: 'none', reason: 'off' }
  const facts = await deployFacts(db, source, repository, { mode: env.mode, served: env.served })
  const skipped = decideSkipped(facts)
  if (skipped) await record(db, skipped, env, now)
  const decision = decideDeploy(facts)
  if (decision.action === 'none') return decision
  if (decision.action !== 'deploy') {
    await record(db, decision, env, now)
    return decision
  }
  // The busy tasks were read before GitHub was asked; they are read again under the lock a run's start takes.
  const admission = await admitDeploy(db, async (tx) => {
    const [made] = await tx
      .insert(selfDeployAttempt)
      .values({
        tag: decision.tag,
        mode: 'auto',
        outcome: 'deploying',
        reason: decision.reason,
        commitBefore: env.served,
        commitTarget: decision.commit,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: selfDeployAttempt.id })
    return made?.id
  })
  if (admission.kind === 'busy') {
    if (admission.tasks.length === 0) return { action: 'none', reason: 'deploying' }
    const wait: Recorded = {
      action: 'wait',
      tag: decision.tag,
      commit: decision.commit,
      reason: `tasks ${admission.tasks.map((id) => `#${id}`).join(', ')} are running; the deploy waits for the next pass`,
    }
    await record(db, wait, env, now)
    return wait
  }
  try {
    await deps.launch({
      attemptId: admission.id,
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
      .where(eq(selfDeployAttempt.id, admission.id))
  }
  return decision
}
