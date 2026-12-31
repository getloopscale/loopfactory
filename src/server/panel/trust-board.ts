/**
 * The Trust surface of the panel (#1959): what the trust layer found in the factory's conversations, read back with
 * the factory's console key, which holds no `trust:content`, so no conversation's text comes back. Each violation is
 * linked to its task when its conversation names one: the trust layer's own `taskId`, else the pass or the message
 * the conversation id names (`trust/conversation.ts`).
 */

import { inArray } from 'drizzle-orm'

import type { Database } from '../db'
import { agentMessage, agentRun } from '../db/schema'
import type { TrustBoard, TrustViolationView } from '../../shared/panel'
import {
  readPolicyViolations,
  readThemes,
  readTrends,
  TrustRateLimited,
  type TrustCallOptions,
  type TrustViolation,
} from '../trust/client'
import { trustBase, type TrustEnv } from '../trust/contract'

/** The most violations the page shows, newest first as the trust layer answers them. */
export const VIOLATIONS_SHOWN = 100

/** The run or message a conversation id names, when it is one the factory sent. */
export function sourceOf(
  conversationId: string | null,
): { kind: 'pass' | 'message'; id: number } | undefined {
  const match = /^(pass|task-message)-(\d+)$/.exec(conversationId ?? '')
  if (!match) return undefined
  return { kind: match[1] === 'pass' ? 'pass' : 'message', id: Number(match[2]) }
}

/** Reads the tasks of the passes and messages named, by conversation id. */
export type TasksOf = (conversationIds: readonly string[]) => Promise<Map<string, number>>

export const dbTasksOf =
  (db: Database): TasksOf =>
  async (conversationIds) => {
    const sources = conversationIds.flatMap((c) => {
      const s = sourceOf(c)
      return s ? [{ ...s, conversationId: c }] : []
    })
    const runs = sources.filter((s) => s.kind === 'pass').map((s) => s.id)
    const messages = sources.filter((s) => s.kind === 'message').map((s) => s.id)
    const found = new Map<string, number>()
    if (runs.length > 0) {
      const rows = await db
        .select({ id: agentRun.id, taskId: agentRun.taskId })
        .from(agentRun)
        .where(inArray(agentRun.id, runs))
      for (const r of rows) if (r.taskId !== null) found.set(`pass-${r.id}`, r.taskId)
    }
    if (messages.length > 0) {
      const rows = await db
        .select({ id: agentMessage.id, taskId: agentMessage.taskId })
        .from(agentMessage)
        .where(inArray(agentMessage.id, messages))
      for (const r of rows) found.set(`task-message-${r.id}`, r.taskId)
    }
    return found
  }

const empty = { violations: [], themes: [], trends: [] }

function whyUnknown(error: unknown): string {
  if (error instanceof TrustRateLimited) {
    return `the trust layer asked to wait ${Math.ceil(error.retryAfterMs / 1000)} s`
  }
  // The client's errors carry no key: they pass through `redactSecrets` and the key is taken out.
  return error instanceof Error ? error.message : String(error)
}

/** The board: `off` with the trust layer unset, `unknown` with why when any read fails, else what it found. */
export async function trustBoard(
  tasksOf: TasksOf,
  options: TrustCallOptions = {},
): Promise<TrustBoard> {
  const env: TrustEnv = options.env ?? process.env
  let base: string | undefined
  try {
    base = trustBase(env)
  } catch (error) {
    return { state: 'unknown', reason: whyUnknown(error), ...empty }
  }
  if (!base) return { state: 'off', reason: null, ...empty }
  let found: [
    TrustViolation[],
    Awaited<ReturnType<typeof readThemes>>,
    Awaited<ReturnType<typeof readTrends>>,
  ]
  try {
    found = await Promise.all([
      readPolicyViolations(options),
      readThemes(options),
      readTrends(options),
    ])
  } catch (error) {
    return { state: 'unknown', reason: whyUnknown(error), ...empty }
  }
  const [violations, themes, trends] = found
  const shown = violations.slice(0, VIOLATIONS_SHOWN)
  const named = shown.flatMap((v) =>
    v.taskId === null && v.conversationId ? [v.conversationId] : [],
  )
  // A task that cannot be read leaves the violation unlinked, never the board unknown.
  const tasks =
    named.length > 0 ? await tasksOf(named).catch(() => new Map<string, number>()) : new Map()
  return {
    state: 'answered',
    reason: null,
    violations: shown.map((v): TrustViolationView => ({
      ...v,
      taskId: v.taskId ?? (v.conversationId ? (tasks.get(v.conversationId) ?? null) : null),
    })),
    themes: themes.map((t) => ({ name: t.name, count: t.count })),
    trends,
  }
}
