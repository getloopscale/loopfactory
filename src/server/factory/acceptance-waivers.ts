import { and, asc, desc, eq, gte, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { changePlan, stageEvent } from '../db/schema'
import type { AcceptanceWaiver } from './change-plan'

/**
 * The acceptance ids the owner waived in a send-back (#1684), with the note of that send-back, oldest first. Only a
 * person's request for changes carries them (`waive` on its intake, written by `requestChanges`), a withdrawn one does
 * not count, and only those after the task's latest plan do: a plan written again may reuse an id for another entry.
 */
export async function acceptanceWaivers(db: Database, taskId: number): Promise<AcceptanceWaiver[]> {
  const [plan] = await db
    .select({ at: changePlan.at })
    .from(changePlan)
    .where(eq(changePlan.taskId, taskId))
    .orderBy(desc(changePlan.id))
    .limit(1)
  if (!plan) return []
  const intakes = await db
    .select({ detail: stageEvent.detail })
    .from(stageEvent)
    .where(
      and(
        eq(stageEvent.taskId, taskId),
        eq(stageEvent.stage, 'intake'),
        gte(stageEvent.at, plan.at),
        sql`${stageEvent.detail}->>'decision' = 'request_changes'`,
        sql`(${stageEvent.detail}->>'withdrawn') is distinct from 'true'`,
        sql`jsonb_typeof(${stageEvent.detail}->'waive') = 'array'`,
      ),
    )
    .orderBy(asc(stageEvent.id))
  const waivers: AcceptanceWaiver[] = []
  for (const { detail } of intakes) {
    const { waive, note } = (detail ?? {}) as { waive?: unknown[]; note?: unknown }
    for (const id of waive ?? []) {
      if (typeof id === 'string') waivers.push({ id, note: typeof note === 'string' ? note : '' })
    }
  }
  return waivers
}
