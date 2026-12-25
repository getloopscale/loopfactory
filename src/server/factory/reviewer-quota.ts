import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { stageEvent } from '../db/schema'
import { quotaResumesAt } from './quota-reset'

type Stop = { harness: string; at: Date; resumesAt: string | null; resetsAt: string | null }

export function activeQuotas(stops: Stop[], now: Date): Map<string, string> {
  const active = new Map<string, string>()
  // Newest first. Only a reliable reset supersedes an earlier one, even if it has passed.
  const resolved = new Set<string>()
  for (const stop of stops) {
    if (resolved.has(stop.harness)) continue
    const stored = stop.resumesAt ? new Date(stop.resumesAt) : undefined
    const reset =
      stored && Number.isFinite(stored.getTime())
        ? stored
        : quotaResumesAt(stop.resetsAt ?? undefined, stop.at)
    if (!reset) continue
    resolved.add(stop.harness)
    if (reset > now) active.set(stop.harness, reset.toISOString())
  }
  return active
}

/**
 * Quota belongs to the account across tasks and roles. Only a failed quota event has the
 * reset instant. Its error starts with the factory's own prefix from Run.quotaStop.
 */
export async function reviewerQuotas(db: Database, names: string[]) {
  const detail = stageEvent.detail
  const harness = sql<string>`substring(${detail}->>'error' from '^the ([a-z0-9-]+) quota ran out[,:]')`
  const stops = await db
    .select({
      harness,
      at: stageEvent.at,
      resumesAt: sql<string | null>`${detail}->>'resumesAt'`,
      resetsAt: sql<string | null>`${detail}->>'resetsAt'`,
    })
    .from(stageEvent)
    .where(
      and(
        eq(stageEvent.stage, 'failed'),
        sql`${detail}->'quota' = 'true'::jsonb`,
        sql`coalesce(${detail}->>'resumesAt', ${detail}->>'resetsAt') is not null`,
        inArray(harness, names),
      ),
    )
    .orderBy(harness, desc(stageEvent.at), desc(stageEvent.id))
  return activeQuotas(stops, new Date())
}
