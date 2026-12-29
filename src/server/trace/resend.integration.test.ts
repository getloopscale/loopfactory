import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { agentRun, ingress, scorerCalibrationLabel, scorerVerdict, task } from '../db/schema'

import { settleOutcome } from './outcome-store'
import { recordPass } from './record'
import { dbResendStore, resendTrace } from './resend'
import { recordVerdict } from './verdict-store'

type Queued = { name: string; input: Record<string, unknown>; idempotencyKey: string }
const queued: Queued[] = []
const enqueueInTransaction = vi.fn(async (_client: unknown, job: Queued) => {
  queued.push(job)
  return { jobId: String(queued.length) }
})
const enqueue = vi.fn(async (job: Queued) => {
  queued.push(job)
  return { jobId: String(queued.length) }
})
vi.mock('../factory/job-backend', () => ({
  jobBackend: () => ({ enqueue, enqueueInTransaction }),
}))

const A = { FACTORY_TRACE_BASE_URL: 'https://looptrace.factory.example.com/v1/lens' }
const B = 'staging.console.example.com'
const at = new Date(Date.UTC(2026, 11, 20, 9))
const period = { from: new Date(Date.UTC(2026, 11, 1)), to: new Date(Date.UTC(2026, 11, 29)) }

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

beforeEach(async () => {
  queued.length = 0
  await getPool().query(
    'truncate table trace_sent, trace_outcome, scorer_verdict, scorer_calibration_label, agent_event, agent_run, task, ingress restart identity cascade',
  )
})

async function aTask() {
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: 'd-resend-1748',
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [row] = await getDb()
    .insert(task)
    .values({
      ingressId: i!.id,
      repository: 'o/resend',
      issueNumber: 1748,
      issueTitle: 't',
      issueBody: '',
    } as never)
    .returning()
  return row!
}

describe('the resend to another LoopTrace (#1748)', () => {
  it('queues again on B what was sent to A, and a second run on B queues nothing', async () => {
    const t = await aTask()
    const runId = await recordPass(
      getDb(),
      {
        taskId: t.id,
        role: 'builder',
        harness: 'claude',
        attempt: 1,
        durationMs: 10,
        ok: true,
        at,
      },
      A,
    )
    await settleOutcome(
      {
        taskId: t.id,
        label: 'released',
        score: 1,
        reason: 'released',
        at: new Date(at.getTime() + 1),
      },
      A,
    )
    await recordVerdict(
      getDb(),
      {
        runId,
        taskId: t.id,
        scorer: 'efficiency',
        role: 'builder',
        outcome: 'judged',
        label: 'efficient',
        score: 1,
        judged: true,
        failed: false,
        reason: 'fine',
        judgeModel: 'judge-model',
        fingerprint: 'f',
      },
      A,
    )
    await getDb().insert(scorerCalibrationLabel).values({
      runId,
      scorer: 'efficiency',
      label: 'efficient',
      labelledBy: 'outcome',
      labelledAt: at,
      source: 'outcome',
    })
    const [verdict] = await getDb().select({ id: scorerVerdict.id }).from(scorerVerdict)
    expect(await getDb().select().from(agentRun)).toHaveLength(1)

    // Everything sent to A, with the truth too, counts as sent there only.
    const onA = await resendTrace(dbResendStore(getDb()), 'looptrace.factory.example.com', period)
    expect(onA).toEqual({ passes: 0, outcomes: 0, verdicts: 0, truths: 1 })

    queued.length = 0
    const onB = await resendTrace(dbResendStore(getDb()), B, period)
    expect(onB).toEqual({ passes: 1, outcomes: 1, verdicts: 1, truths: 1 })
    expect(queued.map((q) => q.idempotencyKey)).toEqual([
      `trace-${runId}`,
      `outcome-${runId}-released`,
      `verdict-${verdict!.id}`,
      `truth-${runId}-efficiency-efficient-${at.getTime()}`,
    ])
    expect(queued.every((q) => q.name === 'export-trace')).toBe(true)

    queued.length = 0
    expect(await resendTrace(dbResendStore(getDb()), B, period)).toEqual({
      passes: 0,
      outcomes: 0,
      verdicts: 0,
      truths: 0,
    })
    expect(queued).toEqual([])
  })
})
