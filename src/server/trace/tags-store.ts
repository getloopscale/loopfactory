import { and, asc, desc, eq, gt, gte, isNotNull, lt, lte, or } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { agentRun, configurationWatch } from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { lastPassesBefore } from '../scoring/calibration'

import { traceDestination, type TraceEnv } from './contract'
import type { OutcomeLabel } from './outcome'
import { OUTCOME_WINDOW_MS } from './outcome-store'
import { claimSent } from './sent-store'
import { outcomeTags, REVERTED_TAG, revertedTagKey } from './tags'

/**
 * The merge commit of the configuration a pass ran under (#1891): the newest configuration watch integrated before
 * it, or undefined when the factory watched none before it.
 */
export async function configShaOf(db: Database, passAt: Date): Promise<string | undefined> {
  const [row] = await db
    .select({ sha: configurationWatch.sha })
    .from(configurationWatch)
    .where(lt(configurationWatch.integratedAt, passAt))
    .orderBy(desc(configurationWatch.integratedAt), desc(configurationWatch.id))
    .limit(1)
  return row?.sha
}

/** The tags of a pass's settled outcome, or undefined for a pass that is gone. */
export async function outcomeTagsOf(
  db: Database,
  runId: number,
  label: OutcomeLabel,
): Promise<string[] | undefined> {
  const [pass] = await db.select({ at: agentRun.at }).from(agentRun).where(eq(agentRun.id, runId))
  if (!pass) return undefined
  return outcomeTags(label, await configShaOf(db, pass.at))
}

type Client = Parameters<ReturnType<typeof jobBackend>['enqueueInTransaction']>[0]

/** Queues the tags of one pass in the caller's transaction, so the job never runs for a claim rolled back. */
export type EnqueueTags = (client: Client, runId: number, tags: string[]) => Promise<unknown>

export const queueTags: EnqueueTags = (client, runId, tags) =>
  jobBackend().enqueueInTransaction(client, {
    name: 'export-trace',
    input: { runId, tags },
    idempotencyKey: `tags-${runId}-${tags.join(',')}`,
  })

/**
 * Tags `reverted` on every pass that ran under a configuration a configuration watch reverted in the last
 * `OUTCOME_WINDOW_MS` (#1891): the task passes recorded after its integration up to the revert, and the last builder
 * pass of the watch's own task, whose merge it reverts. A watch whose revert GitHub did not open is not one. Each pass
 * is claimed in `trace_sent` for the destination and queued once, in one transaction per watch. Returns the passes
 * queued. With no trace base set it claims nothing.
 */
export async function tagRevertedConfigurations(
  db: Database,
  now: Date = new Date(),
  env: TraceEnv = process.env,
  enqueue: EnqueueTags = queueTags,
): Promise<number[]> {
  const destination = traceDestination(env)
  if (!destination) return []
  const since = new Date(now.getTime() - OUTCOME_WINDOW_MS)
  const watches = await db
    .select({
      taskId: configurationWatch.taskId,
      integratedAt: configurationWatch.integratedAt,
      endedAt: configurationWatch.endedAt,
    })
    .from(configurationWatch)
    .where(
      and(
        eq(configurationWatch.status, 'reverted'),
        isNotNull(configurationWatch.revertUrl),
        gte(configurationWatch.endedAt, since),
      ),
    )
    .orderBy(asc(configurationWatch.id))
  const queued: number[] = []
  for (const w of watches) {
    const ended = w.endedAt!
    const runs = await db
      .select({
        id: agentRun.id,
        taskId: agentRun.taskId,
        role: agentRun.role,
        at: agentRun.at,
        conversation: agentRun.conversation,
        quota: agentRun.quota,
      })
      .from(agentRun)
      .where(
        and(
          isNotNull(agentRun.taskId),
          or(
            and(gt(agentRun.at, w.integratedAt), lte(agentRun.at, ended)),
            eq(agentRun.taskId, w.taskId),
          ),
        ),
      )
      .orderBy(asc(agentRun.id))
    const under = runs.filter((r) => r.at > w.integratedAt && r.at <= ended).map((r) => r.id)
    const merged = lastPassesBefore(
      runs
        .filter((r) => r.taskId === w.taskId)
        .map((r) => ({ ...r, runId: r.id, taskId: w.taskId })),
      w.taskId,
      ended,
    )
      .filter((p) => p.role === 'builder')
      .map((p) => p.runId)
    const ids = [...new Set([...under, ...merged])].sort((a, b) => a - b)
    if (ids.length === 0) continue
    const client = await getPool().connect()
    try {
      const sent = await drizzle(client, { schema }).transaction(async (tx) => {
        const claimed = await claimSent(
          tx as unknown as Database,
          destination,
          ids.map(revertedTagKey),
        )
        const fresh = ids.filter((id) => claimed.includes(revertedTagKey(id)))
        for (const id of fresh) await enqueue(client as Client, id, [REVERTED_TAG])
        return fresh
      })
      queued.push(...sent)
    } finally {
      client.release()
    }
  }
  return queued
}
