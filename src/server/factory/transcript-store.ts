import { and, eq, gt, lt, max } from 'drizzle-orm'

import type { Database } from '../db'
import { agentEvent } from '../db/schema'
import type { TranscriptEvent } from '../../shared/panel'

import { pruneArtifacts } from './artifacts'
import { reportEnforcement, enforcementEvent, type ReportEnforcement } from '../trust/enforcement'

import { redactSecrets, toStored, type AgentEvent } from './transcript'

export type Role = 'builder' | 'reviewer' | 'merger'

/** The transcript of a task could not be written. The run's own work is not what failed. */
export class TranscriptWriteError extends Error {
  constructor(taskId: number, cause: unknown) {
    super(
      `the transcript of task ${taskId} could not be written: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
    this.name = 'TranscriptWriteError'
  }
}

/**
 * Writes what the agents of one task do, in order. A harness hands steps over from a stream callback
 * that cannot wait, so each write is chained after the one before: the order in the table is the order
 * the agent did things, and `seq` keeps counting across the runs of the task (builder, reviewer, rework).
 * The first write that fails is kept and thrown by `flush`, so a broken transcript is never silent.
 * A step that `redactSecrets` changed is one `redact_secrets` event of the task (#1960), handed to `report`
 * under the step's `seq` and without the secret.
 */
export class Transcript {
  private chain: Promise<void> = Promise.resolve()
  private failure: unknown

  private constructor(
    private readonly db: Database,
    private readonly taskId: number,
    private next: number,
    private readonly report: ReportEnforcement,
  ) {}

  static async open(
    db: Database,
    taskId: number,
    report: ReportEnforcement = reportEnforcement,
  ): Promise<Transcript> {
    const [row] = await db
      .select({ last: max(agentEvent.seq) })
      .from(agentEvent)
      .where(eq(agentEvent.taskId, taskId))
    return new Transcript(db, taskId, (row?.last ?? 0) + 1, report)
  }

  /** The `seq` of the last step handed to a sink, 0 when there is none: the end of the pass so far. */
  get last(): number {
    return this.next - 1
  }

  /** The callback for one agent run: each event it gets is stored, redacted and cut, in order. */
  sink(role: Role, attempt: number): (event: AgentEvent) => void {
    return (event) => {
      const row = { ...toStored(event), taskId: this.taskId, role, attempt, seq: this.next }
      this.next += 1
      if (redactSecrets(event.content) !== event.content) {
        this.report(
          enforcementEvent('redact_secrets', { taskId: this.taskId }, `${this.taskId}/${row.seq}`),
        )
      }
      this.chain = this.chain
        .then(async () => {
          if (this.failure === undefined) await this.db.insert(agentEvent).values(row)
        })
        .catch((error: unknown) => {
          this.failure ??= error
        })
    }
  }

  /** Waits for every write so far, without judging them: for a run that is already failing. */
  async drain(): Promise<void> {
    await this.chain
  }

  /** Waits for every write so far, and throws if one of them failed. */
  async flush(): Promise<void> {
    await this.chain
    if (this.failure !== undefined) throw new TranscriptWriteError(this.taskId, this.failure)
  }
}

export type StoredEvent = TranscriptEvent

type Row = typeof agentEvent.$inferSelect

export const toTranscriptEvent = (r: Row): TranscriptEvent => ({
  seq: r.seq,
  role: r.role,
  attempt: r.attempt,
  kind: r.kind,
  tool: r.tool,
  content: r.content,
  at: r.at.toISOString(),
})

/** The steps of a task after `afterSeq`, oldest first, at most `limit` of them. */
export async function eventsOf(
  db: Database,
  taskId: number,
  { afterSeq = 0, limit = 1_000 }: { afterSeq?: number; limit?: number } = {},
): Promise<StoredEvent[]> {
  const rows = await db
    .select()
    .from(agentEvent)
    .where(and(eq(agentEvent.taskId, taskId), gt(agentEvent.seq, afterSeq)))
    .orderBy(agentEvent.seq)
    .limit(limit)
  return rows.map(toTranscriptEvent)
}

export const TRANSCRIPT_RETENTION_DAYS = 30

/** Deletes the steps older than the retention, and says how many went. */
export async function pruneTranscripts(db: Database, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - TRANSCRIPT_RETENTION_DAYS * 86_400_000)
  const gone = await db
    .delete(agentEvent)
    .where(lt(agentEvent.at, before))
    .returning({ id: agentEvent.id })
  return gone.length
}

/** Prunes the steps and the files the checks wrote, which are kept as long as the steps are. */
export async function pruneRetained(
  db: Database,
  now = new Date(),
): Promise<{ steps: number; artifacts: number }> {
  const steps = await pruneTranscripts(db, now)
  const artifacts = await pruneArtifacts(
    db,
    new Date(now.getTime() - TRANSCRIPT_RETENTION_DAYS * 86_400_000),
  )
  return { steps, artifacts }
}
