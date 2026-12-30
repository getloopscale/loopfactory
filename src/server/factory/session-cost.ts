import { and, eq, isNotNull, sum } from 'drizzle-orm'

import type { Database } from '../db'
import { agentRun } from '../db/schema'

import type { HarnessResult } from './harness'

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

/** The result with its cost turned into what this pass cost, before it is booked anywhere. */
export async function passCostOf(
  db: Database,
  harness: string,
  result: HarnessResult,
  taskId?: number | null,
): Promise<HarnessResult> {
  if (result.costUsd === undefined || !result.sessionId || !reportsSessionTotal(harness))
    return result
  const before = await sessionCostBefore(db, { harness, sessionId: result.sessionId, taskId })
  return { ...result, costUsd: ownPassCost(harness, result.costUsd, before) }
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
