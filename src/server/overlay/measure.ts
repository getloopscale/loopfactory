import { sql } from 'drizzle-orm'
import { sumUsd, type Measures } from '../../shared/overlay'
import { automaticRunsSincePerson, nextRun } from '../panel/queries'
import type { Database } from '../db'

export const WINDOW = 10
type Outcome = {
  id: number
  autonomous: boolean
  sent_back: boolean
  red: boolean
  cost: number | null
}

export function summarize(rows: Outcome[]): Measures {
  const costs = rows.flatMap((r) => (r.cost === null ? [] : [r.cost]))
  const rate = (key: 'autonomous' | 'sent_back' | 'red') =>
    rows.filter((r) => r[key]).length / (rows.length || 1)
  return {
    tasks: rows.map((r) => r.id),
    autonomous: rate('autonomous'),
    sentBack: rate('sent_back'),
    red: rate('red'),
    costUsd: costs.length ? sumUsd(costs, costs.length) : null,
    unknownCosts: rows.length - costs.length,
  }
}

export function compare(before: Measures, after: Measures) {
  if (!before.tasks.length || after.tasks.length < WINDOW) return
  const worse = []
  if (after.autonomous < before.autonomous) worse.push('fewer autonomous releases')
  if (after.sentBack > before.sentBack) worse.push('more send-backs')
  if (after.red > before.red) worse.push('more red checks')
  if (after.costUsd !== null && before.costUsd !== null && after.costUsd > before.costUsd)
    worse.push('higher cost per task')
  return worse.length
    ? { state: 'undone' as const, reason: worse.join(', ') }
    : { state: 'kept' as const, reason: 'No measured outcome worsened' }
}

// Freeze only completed work at application. Tasks already in flight cannot
// enter the later sample, even when they finish after the change.
export async function sample(db: Database, name: string, since?: Date) {
  type Candidate = Outcome & {
    created: string
    failure: unknown
    failed_at: Date | null
    retries: string
  }
  const completed: Outcome[] = []
  let cursor: Candidate | undefined
  const order = since ? sql`created_at asc,id asc` : sql`created_at desc,id desc`
  // Read past retryable failures until the window contains completed tasks.
  while (completed.length < WINDOW) {
    const page: Candidate[] = (
      await db.execute<Candidate>(sql`
    with cohort as (
      select id,stage,created_at from task where lower(repository)=lower(${name})
      and stage in ('released','failed','handoff')
      ${since ? sql`and created_at >= ${since}` : sql``}
      and (stage <> 'released'
        or exists(select 1 from delivery where task_id=task.id and kind='release')
        or exists(select 1 from stage_event where task_id=task.id and stage='released'))
      and not exists(select 1 from publication where task_id=task.id and status='waiting')
      and not exists(select 1 from release_wait where task_id=task.id and status='waiting')
      ${cursor ? sql`and (created_at,id) ${since ? sql`>` : sql`<`} (${cursor.created}::timestamptz,${cursor.id})` : sql``}
      order by ${order} limit ${WINDOW}
    )
    select t.id, t.created_at::text as created, f.detail as failure, f.at as failed_at,
      case when t.stage='failed' then (select ${automaticRunsSincePerson()} from stage_event where task_id=t.id) end as retries, (
      t.stage='released' and exists(select 1 from delivery where task_id=t.id and kind='release' and actor<>'human')
      and not exists(select 1 from decision d where d.task_id=t.id and d.kind not in ('would_release','withdrawn')
        and not(d.kind='release' and d.note like 'agent:%')
        and not(d.kind='request_changes' and exists(select 1 from stage_event e where e.task_id=t.id
          and e.detail->>'withdrawn'='true' and e.detail->>'decisionId'=d.id::text)))
      and not exists(select 1 from stage_event where task_id=t.id and detail->>'integratedBy'='person')
      and not exists(select 1 from stage_event where task_id=t.id and stage='intake'
        and detail->>'mergeBase'='true' and detail->>'withdrawn' is distinct from 'true'
        and (detail->>'requestedBy'='owner' or (detail->>'requestedBy' is null
          and detail->>'note'='The owner asked for the integration branch to be merged.')))
      and not exists(select 1 from question q, unnest(string_to_array(q.answered_by,',')) author
        where q.task_id=t.id and trim(author)<>'' and trim(author) not like '%[bot]')
      and not exists(select 1 from agent_message where task_id=t.id and mode='guide' and delivery='delivered')
    ) as autonomous,
    exists(select 1 from stage_event where task_id=t.id and stage='intake' and detail->>'decision'='request_changes'
      and detail->>'mergeBase' is distinct from 'true' and detail->>'withdrawn' is distinct from 'true') as sent_back,
    (exists(select 1 from evidence where task_id=t.id and not passed)
      or exists(select 1 from stage_event where task_id=t.id and
        ((stage='handoff' and detail->>'cause'='ci_red') or
         (detail->>'withdrawn' is distinct from 'true' and detail->>'note' like 'The repository''s required checks failed on%')))) as red,
    (select case when count(*)=count(cost_usd) then sum(cost_usd::text::numeric)::float8 end from agent_run where task_id=t.id) as cost
    from cohort t left join lateral (
      select detail,at from stage_event where task_id=t.id and stage='failed' order by id desc limit 1
    ) f on t.stage='failed' order by ${order}`)
    ).rows
    for (const row of page) {
      if (row.failed_at && nextRun({ detail: row.failure, at: row.failed_at }, Number(row.retries)))
        continue
      completed.push(row)
      if (completed.length === WINDOW) break
    }
    if (page.length < WINDOW) break
    cursor = page[page.length - 1]
  }
  return summarize(completed)
}
