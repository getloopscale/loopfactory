import { sql } from 'drizzle-orm'

import type { EvaluationView } from '../../shared/panel'
import type { Database } from '../db'

/** A live `evaluate-change` job as `loopzero_jobs` holds it. */
export type EvaluationJob = {
  id: string
  taskId: number
  /** A worker holds its lease now. */
  running: boolean
  /** Its first lease, kept across retries; null before any worker took it. */
  leasedAt: Date | string | null
  availableAt: Date | string
  createdAt: Date | string
}

const iso = (at: Date | string) => new Date(at).toISOString()
const time = (at: Date | string) => new Date(at).getTime()

/**
 * What each task's evaluation is doing (#1968): a running job says since when; the waiting ones are placed from 1 in
 * the order LoopZero leases jobs of one concurrency key (`available_at`, `created_at`, `id`). A task with a running
 * job is running; one with only waiting jobs takes the best place among them.
 */
export function evaluationViews(jobs: readonly EvaluationJob[]): Map<number, EvaluationView> {
  const views = new Map<number, EvaluationView>()
  for (const job of jobs)
    if (job.running)
      views.set(job.taskId, { state: 'running', since: iso(job.leasedAt ?? job.createdAt) })
  const waiting = jobs
    .filter((job) => !job.running)
    .sort(
      (a, b) =>
        time(a.availableAt) - time(b.availableAt) ||
        time(a.createdAt) - time(b.createdAt) ||
        a.id.localeCompare(b.id),
    )
  waiting.forEach((job, index) => {
    if (!views.has(job.taskId)) views.set(job.taskId, { state: 'waiting', position: index + 1 })
  })
  return views
}

/** The live `evaluate-change` jobs: neither failed for good nor completed. */
async function evaluationJobs(db: Database): Promise<EvaluationJob[]> {
  try {
    const rows = await db.execute<{
      id: string
      task_id: number
      running: boolean
      leased_at: Date | string | null
      available_at: Date | string
      created_at: Date | string
    }>(
      sql`select id, (input->>'taskId')::int as task_id,
            coalesce(locked_until > now(), false) as running,
            leased_at, available_at, created_at
          from loopzero_jobs
          where name = 'evaluate-change' and failed_at is null and completed_at is null`,
    )
    return rows.rows.map((r) => ({
      id: String(r.id),
      taskId: Number(r.task_id),
      running: r.running,
      leasedAt: r.leased_at,
      availableAt: r.available_at,
      createdAt: r.created_at,
    }))
  } catch {
    // The table is made when the worker first starts. Without it nothing is evaluated.
    return []
  }
}

/** The evaluation of each task that has a live one. */
export async function readEvaluations(db: Database): Promise<Map<number, EvaluationView>> {
  return evaluationViews(await evaluationJobs(db))
}
