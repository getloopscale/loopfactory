import { and, eq, isNotNull, sum } from 'drizzle-orm'

import type { Database } from '../db'
import { agentRun } from '../db/schema'

import { costsAgree, primaryModel, type HarnessResult, type ModelUsage } from './harness'

/**
 * The harnesses whose reported cost is the running total of the agent session, not the cost of the call. `claude -p
 * --resume` reports in `total_cost_usd` what the whole session cost so far (#1783), so a pass that resumes one would
 * count every earlier pass again. Codex adds up its own turns within a pass and loopcode reports none.
 */
const SESSION_TOTAL_HARNESSES: ReadonlySet<string> = new Set(['claude-code'])

export function reportsSessionTotal(harness: string): boolean {
  return SESSION_TOTAL_HARNESSES.has(harness)
}

/**
 * What the pass itself cost: the reported value minus what the session had cost before it, for a harness that
 * reports the session's running total. Spend no pass recorded (a terminal on the session) moves the total too, so it
 * never goes below zero. An unknown cost stays unknown.
 */
export function ownPassCost(
  harness: string,
  reported: number | undefined,
  before: number,
): number | undefined {
  if (reported === undefined || !reportsSessionTotal(harness)) return reported
  return Math.max(0, reported - before)
}

type SessionRef = { harness: string; sessionId?: string | null; taskId?: number | null }

/**
 * What the session cost before this pass: the sum of the own costs of its recorded passes, which is the total it
 * last reported. Zero for a harness that does not report running totals or a pass with no session.
 */
export async function sessionCostBefore(db: Database, ref: SessionRef): Promise<number> {
  if (!ref.sessionId || !reportsSessionTotal(ref.harness)) return 0
  const [row] = await db
    .select({ total: sum(agentRun.costUsd) })
    .from(agentRun)
    .where(
      and(
        // The task, when known, lets the lookup use the task's index.
        ref.taskId != null ? eq(agentRun.taskId, ref.taskId) : undefined,
        eq(agentRun.sessionId, ref.sessionId),
        eq(agentRun.harness, ref.harness),
        isNotNull(agentRun.costUsd),
      ),
    )
  const total = Number(row?.total ?? 0)
  return Number.isFinite(total) ? total : 0
}

const EPSILON = 1e-9

type Counted = Exclude<keyof ModelUsage, 'model'>
const COUNTS: readonly Counted[] = [
  'costUsd',
  'tokensIn',
  'tokensOut',
  'cacheReadTokens',
  'cacheCreationTokens',
]

/**
 * What each model took in this pass, from the session's running totals per model and what the session's earlier
 * passes took (#2017). Undefined when that cannot be told: the earlier breakdowns are unknown (`prior` undefined),
 * they name a model the totals do not, a count would go below zero, or the shares do not add up to the pass's own
 * cost. A model that took nothing in this pass is left out, so a model only an earlier pass ran is never claimed. A
 * count an earlier pass did not report for the model is left out for it rather than guessed.
 */
export function ownModelUsage(
  reported: readonly ModelUsage[],
  prior: readonly (readonly ModelUsage[])[] | undefined,
  ownCost: number | undefined,
): ModelUsage[] | undefined {
  if (prior === undefined) return undefined
  const names = new Set(reported.map((entry) => entry.model))
  if (prior.some((pass) => pass.some((entry) => !names.has(entry.model)))) return undefined
  const own: ModelUsage[] = []
  for (const entry of reported) {
    const before = prior.flatMap((pass) => pass.filter((e) => e.model === entry.model))
    const out: ModelUsage = { model: entry.model, costUsd: 0 }
    for (const key of COUNTS) {
      const total = entry[key]
      if (total === undefined || before.some((e) => e[key] === undefined)) continue
      const left = total - before.reduce((a, e) => a + (e[key] ?? 0), 0)
      if (left < -1e-6 - 1e-6 * Math.abs(total)) return undefined
      out[key] = key === 'costUsd' ? Math.max(0, left) : Math.max(0, Math.round(left))
    }
    // A share with no cost and no tokens left did not run in this pass.
    if (COUNTS.every((key) => (out[key] ?? 0) <= EPSILON)) continue
    own.push(out)
  }
  if (own.length === 0 || !costsAgree(own, ownCost)) return undefined
  return own
}

/**
 * The breakdowns of the session's earlier passes that cost something, oldest first; undefined when one of them has
 * none (recorded before #2017, or by a harness run that did not measure it), since the totals cannot then be split.
 */
async function sessionUsageBefore(
  db: Database,
  ref: SessionRef,
): Promise<ModelUsage[][] | undefined> {
  const rows = await db
    .select({ costUsd: agentRun.costUsd, modelUsage: agentRun.modelUsage })
    .from(agentRun)
    .where(
      and(
        ref.taskId != null ? eq(agentRun.taskId, ref.taskId) : undefined,
        eq(agentRun.sessionId, ref.sessionId!),
        eq(agentRun.harness, ref.harness),
        isNotNull(agentRun.costUsd),
      ),
    )
  const out: ModelUsage[][] = []
  for (const row of rows) {
    if (row.modelUsage) out.push(row.modelUsage)
    else if ((row.costUsd ?? 0) > 0) return undefined
  }
  return out
}

/**
 * The result with its cost, and its breakdown per model, turned into what this pass cost, before it is booked
 * anywhere. A breakdown that cannot be made this pass's is dropped, and with several models the pass then names none.
 */
export async function passCostOf(
  db: Database,
  harness: string,
  result: HarnessResult,
  taskId?: number | null,
): Promise<HarnessResult> {
  if (result.costUsd === undefined || !result.sessionId || !reportsSessionTotal(harness))
    return result
  const ref = { harness, sessionId: result.sessionId, taskId }
  const before = await sessionCostBefore(db, ref)
  const costUsd = ownPassCost(harness, result.costUsd, before)
  if (!result.modelUsage) return { ...result, costUsd }
  const { modelUsage: reported, ...rest } = result
  const own = ownModelUsage(reported, await sessionUsageBefore(db, ref), costUsd)
  if (own) return { ...rest, costUsd, modelUsage: own, model: primaryModel(own) ?? null }
  return { ...rest, costUsd, model: reported.length > 1 ? null : result.model }
}

/** An `agent_run` row about to be inserted, with its cost turned into what this pass cost. */
export async function withOwnCost<
  T extends {
    harness: string
    sessionId?: string | null
    taskId?: number | null
    costUsd?: number | null
  },
>(db: Database, values: T): Promise<T> {
  if (values.costUsd == null || !values.sessionId || !reportsSessionTotal(values.harness))
    return values
  const before = await sessionCostBefore(db, values)
  return { ...values, costUsd: ownPassCost(values.harness, values.costUsd, before) ?? null }
}
