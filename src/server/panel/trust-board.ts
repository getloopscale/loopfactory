import type { TrustView } from '../../shared/panel'
import {
  readTrustThemes,
  readTrustTrends,
  readTrustViolations,
  TrustOff,
  type TrustCallOptions,
} from '../trust/client'
import { trustBase, type TrustEnv } from '../trust/contract'
import type { PassTask } from '../trace/spans'

/** The tasks the conversations name, by conversation id (`tasksOfConversations` on the database). */
export type TasksOf = (conversationIds: string[]) => Promise<Map<string, PassTask>>

const nothing = { violations: [], themes: [], trends: [] }

/**
 * What the trust layer found in the factory's workspace (#1959): its policy violations, each linked to its task when
 * the conversation names one, its themes and its trends. `unknown` with why when it did not answer, `off` when it is
 * not configured. It reads no conversation text: the key holds no `trust:content`.
 */
export async function trustView(
  tasksOf: TasksOf,
  env: TrustEnv = process.env,
  send?: typeof fetch,
): Promise<TrustView> {
  let configured: string | undefined
  try {
    configured = trustBase(env)
  } catch (error) {
    return {
      state: 'unknown',
      reason: String(error instanceof Error ? error.message : error),
      ...nothing,
    }
  }
  if (!configured) return { state: 'off', reason: null, ...nothing }
  const options: TrustCallOptions = { env, ...(send ? { send } : {}) }
  try {
    const [violations, themes, trends] = await Promise.all([
      readTrustViolations(options),
      readTrustThemes(options),
      readTrustTrends(options),
    ])
    const ids = violations.map((v) => v.conversationId).filter((id): id is string => !!id)
    const tasks = ids.length ? await tasksOf([...new Set(ids)]) : new Map<string, PassTask>()
    return {
      state: 'answered',
      reason: null,
      violations: violations.map((v) => {
        const owner = v.conversationId ? tasks.get(v.conversationId) : undefined
        return {
          ...v,
          task: owner
            ? { id: owner.id, repository: owner.repository, issueNumber: owner.issueNumber }
            : null,
        }
      }),
      themes,
      trends,
    }
  } catch (error) {
    if (error instanceof TrustOff) return { state: 'off', reason: null, ...nothing }
    // The client's errors never carry a key (`client.ts`).
    return {
      state: 'unknown',
      reason: error instanceof Error ? error.message : String(error),
      ...nothing,
    }
  }
}
