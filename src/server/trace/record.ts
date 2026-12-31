import { and, asc, eq, gte, lte, lt, desc } from 'drizzle-orm'

import type { Database } from '../db'
import { agentEvent, agentRun, configurationRevision, repository, task } from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { buildCommit } from '../factory/build-identity'
import { jobBackend } from '../factory/job-backend'

import { queueEndedConversation } from '../trust/conversation-store'

import { traceDestination, type TraceEnv } from './contract'
import { claimSent } from './sent-store'
import { agentVersionOf, type PassEvent, type PassRun, type PassTask } from './spans'

type NewRun = typeof agentRun.$inferInsert

export type EnqueueTrace = (runId: number) => Promise<unknown>

/**
 * The one key of a pass's export: recording or backfilling it twice queues it once while the queue holds the key.
 * After it is released a second backfill queues the pass again, which sends the same trace and span ids. Looptrace
 * drops spans it has already seen and never replaces them, so what is learned of a pass later (its task's outcome)
 * is a new span on its trace (`trace/outcome.ts`), never a resend.
 */
export const traceKey = (runId: number) => `trace-${runId}`

export const queueTrace: EnqueueTrace = (runId) =>
  jobBackend().enqueue({
    name: 'export-trace',
    input: { runId },
    idempotencyKey: traceKey(runId),
  })

type Client = Parameters<ReturnType<typeof jobBackend>['enqueueInTransaction']>[0]

/** Queues the export of one pass in the caller's transaction, as the owner's resend does (`trace/resend.ts`). */
export type EnqueueTraceInTransaction = (client: Client, runId: number) => Promise<unknown>

export const queueTraceInTransaction: EnqueueTraceInTransaction = (client, runId) =>
  jobBackend().enqueueInTransaction(client, {
    name: 'export-trace',
    input: { runId },
    idempotencyKey: traceKey(runId),
  })

/**
 * The configuration a task's pass runs under (#1886): the active overlay revision of its repository and, for the
 * factory's own repository, the commit of the running build, which holds the agents' configuration. It is read when
 * the pass is recorded and stored with it, so every export of the pass sends the same `agent.version`.
 */
export async function passConfigurationVersion(
  db: Database,
  taskId: number,
  commit: () => string | null = buildCommit,
): Promise<string | null> {
  const [owner] = await db
    .select({ repository: task.repository })
    .from(task)
    .where(eq(task.id, taskId))
  if (!owner) return null
  const [revision] = await db
    .select({ id: configurationRevision.id })
    .from(configurationRevision)
    .innerJoin(repository, eq(repository.id, configurationRevision.repositoryId))
    .where(
      and(
        eq(repository.fullName, owner.repository),
        eq(configurationRevision.section, 'overlay'),
        eq(configurationRevision.state, 'active'),
      ),
    )
  return agentVersionOf({
    overlayRevision: revision?.id ?? null,
    ...(isFactoryRepository(owner.repository) ? { configurationCommit: commit() } : {}),
  })
}

/**
 * Stores a finished pass with the configuration it ran under (`passConfigurationVersion`, null when it cannot be read)
 * and, when `FACTORY_TRACE_BASE_URL` is set, queues its export and records it as sent to that destination (`trace_sent`). A queue that fails is logged and never the run's: the pass is on record.
 * With the trust layer on, it queues the pass's transcript for it as well (`trust/conversation-store.ts`).
 */
export async function recordPass(
  db: Database,
  values: NewRun,
  env: TraceEnv = process.env,
  enqueue: EnqueueTrace = queueTrace,
): Promise<number> {
  let agentVersion = values.agentVersion ?? null
  if (values.taskId != null && agentVersion === null) {
    try {
      agentVersion = await passConfigurationVersion(db, values.taskId)
    } catch (error) {
      console.warn(`agent_version_unread task=${values.taskId}: ${String(error)}`)
    }
  }
  const [row] = await db
    .insert(agentRun)
    .values({ ...values, agentVersion })
    .returning({ id: agentRun.id })
  const id = row!.id
  if (values.taskId == null) return id
  try {
    const destination = traceDestination(env)
    if (destination) {
      await enqueue(id)
      await claimSent(db, destination, [traceKey(id)])
    }
  } catch (error) {
    console.warn(`trace_not_queued run=${id}: ${String(error)}`)
  }
  // The pass's transcript goes to the trust layer's observation plane too, once per destination (#1959).
  await queueEndedConversation(db, { kind: 'pass', runId: id }, { env })
  return id
}

/** The transcript keeps three roles; the others are read as one of them. */
export const transcriptRoleOf = (role: PassRun['role']): 'builder' | 'reviewer' | 'merger' =>
  role === 'planner'
    ? 'builder'
    : role === 'security' || role === 'lens'
      ? 'reviewer'
      : (role as 'merger')

/**
 * A pass and its steps, or undefined when the pass has no task or no steps left. A pass that stored its
 * `seq` range reads exactly that. An older one is read by its task, role and attempt, from the end of the
 * previous pass of the same three to its own end: the best that was kept, and it may take a neighbour's steps.
 */
export async function loadPass(
  db: Database,
  runId: number,
): Promise<{ run: PassRun; task: PassTask; events: PassEvent[] } | undefined> {
  const [run] = await db.select().from(agentRun).where(eq(agentRun.id, runId))
  if (!run || run.taskId === null) return undefined
  const [owner] = await db.select().from(task).where(eq(task.id, run.taskId))
  if (!owner) return undefined
  const role = transcriptRoleOf(run.role)
  const same = and(
    eq(agentEvent.taskId, run.taskId),
    eq(agentEvent.role, role),
    eq(agentEvent.attempt, run.attempt),
  )
  let range
  if (run.eventFrom !== null && run.eventTo !== null) {
    range = and(
      eq(agentEvent.taskId, run.taskId),
      gte(agentEvent.seq, run.eventFrom),
      lte(agentEvent.seq, run.eventTo),
    )
  } else {
    const [before] = await db
      .select({ at: agentRun.at })
      .from(agentRun)
      .where(
        and(
          eq(agentRun.taskId, run.taskId),
          eq(agentRun.attempt, run.attempt),
          lt(agentRun.id, run.id),
        ),
      )
      .orderBy(desc(agentRun.id))
    range = and(
      same,
      lte(agentEvent.at, run.at),
      before ? gte(agentEvent.at, before.at) : undefined,
    )
  }
  const events = await db.select().from(agentEvent).where(range).orderBy(asc(agentEvent.seq))
  if (events.length === 0) return undefined
  return { run, task: owner, events }
}
