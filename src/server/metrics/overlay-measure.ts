import { sql } from 'drizzle-orm'
import type { Measures } from '../../shared/overlay'
import type { Database } from '../db'

export const WINDOW = 10
type Outcome = {
  id: number
  released: boolean
  sentBack: boolean
  red: boolean
  cost: number | null
}

export function summarize(rows: Outcome[]): Measures {
  const rate = (key: 'released' | 'sentBack' | 'red') =>
    rows.filter((r) => r[key]).length / (rows.length || 1)
  return {
    tasks: rows.map((r) => r.id),
    released: rate('released'),
    sentBack: rate('sentBack'),
    red: rate('red'),
    cost:
      rows.length && rows.every((r) => r.cost !== null)
        ? rows.reduce((sum, r) => sum + r.cost!, 0) / rows.length
        : null,
  }
}

export function compare(before: Measures, after: Measures) {
  if (before.tasks.length < WINDOW || after.tasks.length < WINDOW) return
  const worse = [
    after.released < before.released && 'fewer releases without a person',
    after.sentBack > before.sentBack && 'more send-backs',
    after.red > before.red && 'more red checks',
    before.cost !== null &&
      after.cost !== null &&
      after.cost > before.cost &&
      'higher cost per task',
  ].filter(Boolean)
  return worse.length
    ? { state: 'undone' as const, outcome: worse.join(', ') }
    : { state: 'kept' as const, outcome: 'No comparable measure worsened.' }
}

/** Snapshot the baseline at apply time. A release claim alone does not mean the task shipped. */
export async function sample(db: Database, name: string, at: Date, side: 'before' | 'after') {
  const before = side === 'before'
  const result = await db.execute<Outcome>(sql`
    with eligible as (
      select t.id, t.stage, coalesce((select min(at) from stage_event where task_id=t.id and stage='sandbox'), t.created_at) as started
      from task t where lower(t.repository)=lower(${name})
        and (t.stage in ('failed','handoff') or (t.stage='released' and exists
          (select 1 from delivery where task_id=t.id and kind='release')))
    ), cohort as (
      select * from eligible where started ${before ? sql`<` : sql`>=`} ${at}
      order by started ${before ? sql`desc` : sql`asc`}, id limit ${WINDOW}
    )
    select c.id,
      c.stage='released' and not exists (select 1 from decision where task_id=c.id
        and kind <> 'would_release' and not (kind='release' and note like 'agent:%'))
        and not exists (select 1 from agent_message where task_id=c.id and author='owner'
          and mode='guide' and delivery='delivered')
        and not exists (select 1 from delivery where task_id=c.id and kind='release' and actor='human')
        and not exists (select 1 from stage_event where task_id=c.id and stage='waiting') as released,
      exists (select 1 from stage_event where task_id=c.id and stage='intake'
        and detail->>'decision'='request_changes' and detail->>'withdrawn' is distinct from 'true') as "sentBack",
      exists (select 1 from evidence where task_id=c.id and not passed) as red,
      (select case when count(*)=count(cost_usd) then sum(cost_usd)::float8 end from agent_run where task_id=c.id) as cost
    from cohort c`)
  return summarize(result.rows)
}
