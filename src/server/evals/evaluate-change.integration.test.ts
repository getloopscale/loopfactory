import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, stageEvent, task } from '../db/schema'
import { jobBackend } from '../factory/job-backend'
import { evaluateChange, queueEvaluation } from './evaluate-change'
import type { TrialReceipt } from './check-receipt'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query('truncate loopzero_jobs,stage_event,task,ingress restart identity cascade')
})
afterAll(() => getStorageManager().dispose())

const sha = 'a'.repeat(40)
const signal = new AbortController().signal
const draft = {
  sha,
  reason: 'held',
  cause: 'agent_configuration' as const,
  pullRequestUrl: 'https://github.com/o/r/pull/1',
}
async function queue(issueNumber = 1) {
  const db = getDb()
  const [source] = await db
    .insert(ingress)
    .values({
      deliveryId: String(issueNumber),
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'test',
    })
    .returning()
  const [row] = await db
    .insert(task)
    .values({
      ingressId: source.id,
      repository: 'o/r',
      issueNumber,
      issueTitle: 'Held',
      stage: 'review',
      headSha: sha,
    })
    .returning()
  return queueEvaluation(row.id, draft, 'Review the draft')
}

it('keeps the second held task queued until the first evaluation finishes', async () => {
  const first = await queue()
  const second = await queue(2)
  const backend = jobBackend()
  const [lease] = await backend.dequeue({})
  expect(lease.input).toEqual(first)
  expect(await backend.dequeue({})).toEqual([])
  await backend.ack(lease.jobId)
  expect((await backend.dequeue({}))[0].input).toEqual(second)
})

it.each(['pass', 'failure', 'incomplete'] as const)(
  'hands over a %s comparison once without integration',
  async (status) => {
    const input = await queue()
    const summary = {
      cases: 1,
      passed: status === 'pass' ? 1 : 0,
      passRate: 0,
      meanCostUsd: 0,
      meanDurationMs: 0,
    }
    const receipt: TrialReceipt = {
      mode: 'trial',
      fingerprint: 'fp',
      commit: sha,
      completedAt: 'now',
      baselineCommit: 'baseline',
      results: [],
      comparison: {
        ok: status === 'pass',
        now: summary,
        before: summary,
        regressions: [],
        improvements: [],
        costNotes: [],
        unmeasured: status === 'incomplete' ? ['case'] : [],
        reasons: [],
        pValue: 1,
      },
    }
    const run = vi.fn(async () => receipt)
    const db = getDb()
    const notice = await evaluateChange(db, input, signal, false, run)
    expect(notice?.comment).toContain('Trial evaluation')
    expect(await evaluateChange(db, input, signal, false, run)).toBeUndefined()
    expect(run).toHaveBeenCalledOnce()
    const [row] = await db.select().from(task)
    expect(row).toMatchObject({
      stage: 'handoff',
      mergedSha: null,
      pullRequestUrl: draft.pullRequestUrl,
    })
    const [event] = await db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({ cause: 'agent_configuration', sha, evaluation: receipt })
  },
)

it('settles an expired lease without paying for another run', async () => {
  const input = await queue()
  const run = vi.fn()
  const notice = await evaluateChange(getDb(), input, signal, true, run)
  expect(run).not.toHaveBeenCalled()
  expect(notice?.comment).toContain('interrupted')
})

it('ignores a superseded approval of the same SHA and cancellation during evaluation', async () => {
  const input = await queue()
  const next = await queueEvaluation(input.taskId, draft, 'new')
  const db = getDb()
  const run = vi.fn(async () => {
    await db.update(task).set({ stage: 'cancelled' }).where(eq(task.id, input.taskId))
    return { error: 'stopped' }
  })
  expect(await evaluateChange(db, input, signal, false, run)).toBeUndefined()
  expect(run).not.toHaveBeenCalled()
  expect(await evaluateChange(db, next, signal, false, run)).toBeUndefined()
  expect(run).toHaveBeenCalledOnce()
  expect((await db.select().from(task))[0].stage).toBe('cancelled')
})
