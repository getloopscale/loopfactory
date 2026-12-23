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
import { deployFacts, newestAttempt, type DeploySource } from './facts'
import { readDrain, readResult, resultPath, settlePending, type ResultRead } from './results'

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
    const active = read.kind === 'missing' ? await deps.unitActive(unitName(attempt.tag)) : null
    const settlement = settlePending(read, attempt.createdAt, now, active)
    const drain = (read.kind === 'result' && read.result.drain) || readDrain(path)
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
        reason: result.reason,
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
        publicationBaseline: facts.publicationBaseline,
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
  const [ended] = await db
    .update(selfDeployAttempt)
    .set({
      outcome: result.ok && !expired ? 'gate_passed' : 'gate_failed',
      reason: expired && result.ok ? 'staging gate timed out' : result.reason,
      endedAt,
    })
    .where(and(eq(selfDeployAttempt.id, id), eq(selfDeployAttempt.outcome, 'gating')))
    .returning({ id: selfDeployAttempt.id })
  return !!ended
}

/** Run at most one gate. Re-read releases and ancestry after it, before claiming production. */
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
  const gate = nextGate(facts)
  let decision = decideDeploy(facts)
  if (gate && decision.action !== 'deploy') {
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
      if (!(await check(db, env, deps.gate, now, facts, gate)))
        return { action: 'none', reason: 'gating' }
      facts = await deployFacts(db, source, repository, env)
      decision = decideDeploy(facts)
    }
  }
  const mode = env.mode
  if (decision.action !== 'deploy' && facts.unresolved && !nextGate(facts)) {
    const { tag } = facts.unresolved
    decision = {
      action: 'blocked',
      tag,
      commit: '',
      reason: `could not resolve the commit of ${tag}. The next pass will retry.`,
    }
  }
  if (decision.action === 'none') {
    if (facts.current && !facts.publicationBaseline) {
      const { tag, commit, publishedAt } = facts.current
      await claim(db, facts.lastId, async (tx) => {
        const [row] = await tx
          .insert(selfDeployAttempt)
          .values({
            tag,
            mode,
            commitBefore: commit,
            commitTarget: commit,
            outcome: 'current',
            reason: 'production already serves this release',
            publicationBaseline: publishedAt,
            createdAt: now(),
            endedAt: now(),
          })
          .returning({ id: selfDeployAttempt.id })
        return row.id
      })
    }
    return decision
  }
  const { tag, commit, reason } = decision
  const base = { tag, commitBefore: env.served, commitTarget: commit, reason, createdAt: now() }
  if (decision.action !== 'deploy') {
    const last = await newestAttempt(db, tag)
    if (recordable(decision, last)) {
      const outcome = decision.action
      await claim(db, facts.lastId, async (tx) => {
        const [row] = await tx
          .insert(selfDeployAttempt)
          .values({
            ...base,
            mode,
            outcome,
            publicationBaseline: facts.publicationBaseline,
            endedAt: now(),
          })
          .returning({ id: selfDeployAttempt.id })
        return row.id
      })
    }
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
      .where(eq(selfDeployAttempt.id, id))
  }
  return decision
}
