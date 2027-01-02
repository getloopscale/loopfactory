import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentEvent,
  agentRun,
  ingress,
  review,
  scorerCalibration,
  scorerCalibrationLabel,
  scorerCalibrationResult,
  stageEvent,
  task,
} from '../db/schema'

import {
  LabelRefused,
  NothingLabelled,
  candidates,
  evidenceOf,
  queueStale,
  requestCalibration,
  saveLabel,
} from './calibration-store'
import { CALIBRATION_MIN_LABELS, CALIBRATION_SET_MAX } from './calibration'
import { passBandOf, recordOutcomeLabels } from './outcome-store'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  seq = 0
  await getPool().query(
    'truncate table scorer_calibration_result, scorer_calibration, scorer_calibration_label, agent_event, agent_run, stage_event, task, ingress restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

let seq = 0
const NOW = new Date('2026-12-22T12:00:00Z')
const HOUR = 60 * 60_000

async function aTask(issueNumber: number) {
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: `d-${issueNumber}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created' as const,
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [row] = await getDb()
    .insert(task)
    .values({
      ingressId: i!.id,
      repository: 'getloopscale/loopfactory',
      issueNumber,
      issueTitle: 't',
      stage: 'done',
    })
    .returning({ id: task.id })
  return row!.id
}

async function aPass(
  taskId: number,
  over: Partial<typeof agentRun.$inferInsert> = {},
): Promise<number> {
  const from = ++seq
  const to = ++seq
  const role = (over.role ?? 'builder') as 'builder' | 'reviewer' | 'merger'
  await getDb()
    .insert(agentEvent)
    .values([
      { taskId, role, attempt: 1, seq: from, kind: 'message', content: 'starting' },
      { taskId, role, attempt: 1, seq: to, kind: 'message', content: 'done' },
    ])
  const [run] = await getDb()
    .insert(agentRun)
    .values({
      taskId,
      role,
      harness: 'claude-code',
      attempt: 1,
      durationMs: 1000,
      ok: true,
      eventFrom: from,
      eventTo: to,
      at: new Date(NOW.getTime() - HOUR),
      ...over,
    })
    .returning({ id: agentRun.id })
  return run!.id
}

describe('the labels of a person (#1235)', () => {
  it('stores a label with who gave it and when, and a new one replaces it', async () => {
    const runId = await aPass(await aTask(1))
    await saveLabel(getDb(), {
      runId,
      scorer: 'efficiency',
      label: 'efficient',
      by: 'owner',
      now: NOW,
    })
    const later = new Date(NOW.getTime() + HOUR)
    await saveLabel(getDb(), {
      runId,
      scorer: 'efficiency',
      label: 'severely_wasteful',
      by: 'owner',
      now: later,
    })
    expect(await getDb().select().from(scorerCalibrationLabel)).toMatchObject([
      {
        runId,
        scorer: 'efficiency',
        label: 'severely_wasteful',
        labelledBy: 'owner',
        labelledAt: later,
      },
    ])
  })

  it('refuses a label of another scorer, one for a role the scorer does not judge, or an unknown pass', async () => {
    const taskId = await aTask(1)
    const builder = await aPass(taskId)
    const reviewer = await aPass(taskId, { role: 'reviewer' })
    const refused = (input: { runId: number; scorer: string; label: string }) =>
      saveLabel(getDb(), { ...input, by: 'owner' }).catch((error: unknown) => error)
    expect(await refused({ runId: builder, scorer: 'efficiency', label: 'concise' })).toMatchObject(
      { problem: 'label' },
    )
    expect(
      await refused({ runId: reviewer, scorer: 'efficiency', label: 'efficient' }),
    ).toBeInstanceOf(LabelRefused)
    expect(await refused({ runId: 999, scorer: 'efficiency', label: 'efficient' })).toMatchObject({
      problem: 'pass',
    })
    expect(await refused({ runId: builder, scorer: 'taste', label: 'efficient' })).toMatchObject({
      problem: 'scorer',
    })
  })
})

describe('a label of a pass no scorer judges (#1235)', () => {
  it('refuses an answer to the owner and a quota stop', async () => {
    const taskId = await aTask(1)
    const conversation = await aPass(taskId, { conversation: true })
    const quota = await aPass(taskId, { quota: true })
    for (const runId of [conversation, quota]) {
      const refused = await saveLabel(getDb(), {
        runId,
        scorer: 'efficiency',
        label: 'efficient',
        by: 'owner',
      }).catch((error: unknown) => error)
      expect(refused).toMatchObject({ problem: 'pass' })
    }
    expect(await getDb().select().from(scorerCalibrationLabel)).toEqual([])
  })
})

describe('the passes offered for a label (#1235)', () => {
  it('puts the passes that went badly first, with what went badly, and keeps a labelled one', async () => {
    const calm = await aPass(await aTask(1))
    const rough = await aTask(2)
    // Sent back by a person after its first attempt: the next run starts at attempt 1 again.
    const sentBack = await aPass(rough, { ok: false, at: new Date(NOW.getTime() - 3 * HOUR) })
    await getDb()
      .insert(stageEvent)
      .values([
        {
          taskId: rough,
          stage: 'intake',
          detail: { decision: 'request_changes', note: 'redo it', decisionId: 1 },
          at: new Date(NOW.getTime() - 2 * HOUR),
        },
        {
          taskId: rough,
          stage: 'failed',
          detail: { error: 'no time left for the review: 2 minutes' },
          at: new Date(NOW.getTime() - 30 * 60_000 - 1),
        },
      ])
    for (let i = 0; i < 3; i++) await aPass(rough, { role: 'reviewer' })
    const old = await aPass(await aTask(3), { at: new Date(NOW.getTime() - 40 * 24 * HOUR) })
    await saveLabel(getDb(), { runId: old, scorer: 'efficiency', label: 'efficient', by: 'owner' })
    // A pass still settling is not offered.
    await aPass(await aTask(4), { at: new Date(NOW.getTime() - 60_000) })

    const list = await candidates(getDb(), NOW)
    expect(list[0]).toMatchObject({
      runId: old,
      labels: [{ scorer: 'efficiency', label: 'efficient' }],
    })
    const rest = list.slice(1)
    expect(rest[0]).toMatchObject({
      runId: sentBack,
      attempt: 1,
      signals: ['sent_back', 'error', 'review_rounds', 'out_of_time'],
    })
    // The reviews after the send-back were not sent back.
    expect(rest.slice(1, 4).map((c) => c.signals)).toEqual([
      ['review_rounds', 'out_of_time'],
      ['review_rounds', 'out_of_time'],
      ['review_rounds', 'out_of_time'],
    ])
    expect(rest.map((c) => c.runId)).toContain(calm)
    expect(rest).toHaveLength(5)
  })

  it('does not call an attempt the factory retried on its own a send-back', async () => {
    const taskId = await aTask(1)
    await aPass(taskId, { at: new Date(NOW.getTime() - 3 * HOUR) })
    await getDb()
      .insert(stageEvent)
      .values({
        taskId,
        stage: 'intake',
        detail: { decision: 'retry', note: 'checks failed', automatic: true },
        at: new Date(NOW.getTime() - 2 * HOUR),
      })
    await aPass(taskId, { attempt: 2 })
    const list = await candidates(getDb(), NOW)
    expect(list.map((c) => c.signals)).toEqual([[], []])
  })

  it('gives a send-back to the pass that was sent back, past a conversation, and not when withdrawn', async () => {
    const talked = await aTask(1)
    const worked = await aPass(talked, { at: new Date(NOW.getTime() - 4 * HOUR) })
    // The owner talked to the builder (a builder pass of the conversation), then sent the work back.
    await aPass(talked, { conversation: true, at: new Date(NOW.getTime() - 3 * HOUR) })
    const withdrawn = await aTask(2)
    const kept = await aPass(withdrawn, { at: new Date(NOW.getTime() - 4 * HOUR) })
    await getDb()
      .insert(stageEvent)
      .values([
        {
          taskId: talked,
          stage: 'intake',
          detail: { decision: 'request_changes', note: 'redo', decisionId: 1 },
          at: new Date(NOW.getTime() - 2 * HOUR),
        },
        {
          taskId: withdrawn,
          stage: 'intake',
          detail: { decision: 'request_changes', note: 'redo', decisionId: 2, withdrawn: true },
          at: new Date(NOW.getTime() - 2 * HOUR),
        },
      ])
    const list = await candidates(getDb(), NOW)
    expect(list.map((c) => [c.runId, c.signals])).toEqual([
      [worked, ['sent_back']],
      [kept, []],
    ])
  })

  it('always offers every labelled pass, however many newer passes there are', async () => {
    const labelled = await aPass(await aTask(1), { at: new Date(NOW.getTime() - 3 * HOUR) })
    await saveLabel(getDb(), {
      runId: labelled,
      scorer: 'efficiency',
      label: 'severely_wasteful',
      by: 'owner',
    })
    const newer = []
    for (let i = 0; i < 3; i++) newer.push(await aPass(await aTask(10 + i)))
    const list = await candidates(getDb(), NOW, 2)
    expect(list.map((c) => c.runId)).toEqual([labelled, newer[2], newer[1]])
  })

  it('shows what the judge reads of a pass', async () => {
    const runId = await aPass(await aTask(1))
    const message = await evidenceOf(getDb(), runId, 'task_compliance')
    expect(message).toContain('Scorer: task_compliance')
    expect(message).toContain('[1] message: starting')
    expect(await evidenceOf(getDb(), runId, 'taste')).toBeUndefined()
    // A retired scorer (#1947) is no scorer any more.
    expect(await evidenceOf(getDb(), runId, 'verbosity')).toBeUndefined()
  })

  it('shows the change the pass pushed to a task-compliance judge only, and says when it cannot be read (#2041)', async () => {
    const taskId = await aTask(1)
    const runId = await aPass(taskId)
    const from = 'a'.repeat(40)
    const sha = 'b'.repeat(40)
    await getDb()
      .insert(stageEvent)
      .values({
        taskId,
        stage: 'push',
        detail: { branch: 'factory/1', builder: true, from, sha },
        at: new Date(NOW.getTime() - HOUR + 60_000),
      })
    const reads: string[][] = []
    const read = async (repository: string, base: string, head: string) => {
      reads.push([repository, base, head])
      return { files: [{ path: 'src/a.ts', status: 'modified', patch: '+new' }], truncated: false }
    }
    const message = await evidenceOf(getDb(), runId, 'task_compliance', read)
    expect(message).toContain(`Commit ${sha}, pushed by this pass, compared with commit ${from}`)
    expect(message).toContain('--- src/a.ts\n+new\n</change>')
    expect(reads).toEqual([['getloopscale/loopfactory', from, sha]])
    expect(await evidenceOf(getDb(), runId, 'efficiency', read)).not.toContain('<change>')
    expect(reads).toHaveLength(1)
    // With no reader the owner is told the change was not read, never shown a pass that changed nothing.
    expect(await evidenceOf(getDb(), runId, 'task_compliance')).toContain(
      'The change of this pass is not available: the change could not be read here.',
    )
  })

  it("shows an efficiency judge its role's band, and no other judge (#1812)", async () => {
    const runId = await aPass(await aTask(1), { costUsd: 1.5 })
    expect(await evidenceOf(getDb(), runId, 'efficiency')).toContain(
      'band of the builder role over the period',
    )
    expect(await evidenceOf(getDb(), runId, 'task_compliance')).not.toContain('band of the')
  })
})

describe('requestCalibration (#1235)', () => {
  it('copies the labelled set as it is, so a later label does not change the run', async () => {
    const taskId = await aTask(1)
    const a = await aPass(taskId)
    const b = await aPass(taskId, { role: 'merger' })
    await saveLabel(getDb(), { runId: a, scorer: 'efficiency', label: 'efficient', by: 'owner' })
    await saveLabel(getDb(), {
      runId: b,
      scorer: 'efficiency',
      label: 'significant_waste',
      by: 'owner',
    })
    const id = await requestCalibration(getDb(), {
      scorer: 'efficiency',
      judgeModel: 'm',
      fingerprint: 'f',
      by: 'owner',
    })
    await saveLabel(getDb(), {
      runId: a,
      scorer: 'efficiency',
      label: 'severely_wasteful',
      by: 'owner',
    })
    expect(
      await getDb().select().from(scorerCalibrationResult).orderBy(scorerCalibrationResult.runId),
    ).toMatchObject([
      { calibrationId: id, runId: a, role: 'builder', humanLabel: 'efficient', outcome: null },
      {
        calibrationId: id,
        runId: b,
        role: 'merger',
        humanLabel: 'significant_waste',
        outcome: null,
      },
    ])
  })

  it('draws the rare failures of the outcome labels and records how many of each it drew (#1826)', async () => {
    const taskId = await aTask(1)
    const person = await aPass(taskId)
    await saveLabel(getDb(), {
      runId: person,
      scorer: 'efficiency',
      label: 'efficient',
      by: 'owner',
    })
    // Three old failures, then many newer passes: the newest labels alone would hold no failure.
    const rows: (typeof scorerCalibrationLabel.$inferInsert)[] = []
    for (let i = 0; i < 3 + CALIBRATION_SET_MAX; i++) {
      rows.push({
        runId: await aPass(taskId),
        scorer: 'efficiency',
        label: i < 3 ? 'severely_wasteful' : 'efficient',
        labelledBy: 'outcome',
        labelledAt: NOW,
        source: 'outcome',
      })
    }
    await getDb().insert(scorerCalibrationLabel).values(rows)
    const id = await requestCalibration(getDb(), {
      scorer: 'efficiency',
      judgeModel: 'm',
      fingerprint: 'f',
      by: 'owner',
    })
    const entries = await getDb()
      .select()
      .from(scorerCalibrationResult)
      .where(eq(scorerCalibrationResult.calibrationId, id))
    expect(entries).toHaveLength(CALIBRATION_SET_MAX)
    expect(entries.filter((e) => e.humanLabel === 'severely_wasteful')).toHaveLength(3)
    expect(entries.map((e) => e.runId)).toContain(person)
    const [run] = await getDb().select().from(scorerCalibration).where(eq(scorerCalibration.id, id))
    expect(run).toMatchObject({ drawnFailing: 3, drawnPassing: CALIBRATION_SET_MAX - 4 })
  })

  it('refuses a scorer with nothing labelled', async () => {
    await expect(
      requestCalibration(getDb(), {
        scorer: 'task_compliance',
        judgeModel: 'm',
        fingerprint: 'f',
        by: 'owner',
      }),
    ).rejects.toBeInstanceOf(NothingLabelled)
  })
})

/** A released task approved in its first review round, with one builder pass and nothing sent back. */
async function aReleasedTask(issueNumber: number) {
  const taskId = await aTask(issueNumber)
  await getDb().update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
  await getDb().insert(review).values({
    taskId,
    round: 1,
    sha: 'abc',
    reviewer: 'reviewer',
    verdict: 'approve',
    summary: 'ok',
    findings: [],
  })
  return { taskId, runId: await aPass(taskId) }
}

const outcomeRows = () =>
  getDb()
    .select({
      runId: scorerCalibrationLabel.runId,
      scorer: scorerCalibrationLabel.scorer,
      label: scorerCalibrationLabel.label,
      source: scorerCalibrationLabel.source,
    })
    .from(scorerCalibrationLabel)
    .orderBy(scorerCalibrationLabel.runId)

const JUDGE = { judgeModel: 'm', fingerprint: 'f' }

describe('outcome labels (#1659)', () => {
  it('labels a pass from what became of its task, and never lists it for a person', async () => {
    const { runId } = await aReleasedTask(1)
    expect(await recordOutcomeLabels(getDb(), NOW)).toBe(1)
    expect(await outcomeRows()).toEqual([
      { runId, scorer: 'task_compliance', label: 'fully_compliant', source: 'outcome' },
    ])
    expect(await recordOutcomeLabels(getDb(), NOW)).toBe(0)
    const listed = (await candidates(getDb(), NOW)).find((c) => c.runId === runId)
    expect(listed?.labels).toEqual([])
  })

  it('removes an outcome label once the outcome no longer says it', async () => {
    const { taskId } = await aReleasedTask(1)
    await recordOutcomeLabels(getDb(), NOW)
    await getDb().update(task).set({ stage: 'review' }).where(eq(task.id, taskId))
    expect(await recordOutcomeLabels(getDb(), NOW)).toBe(1)
    expect(await outcomeRows()).toEqual([])
  })

  it("a person's label replaces the outcome label in the next run", async () => {
    const { runId } = await aReleasedTask(1)
    await recordOutcomeLabels(getDb(), NOW)
    await requestCalibration(getDb(), { scorer: 'task_compliance', ...JUDGE, by: 'stale' })
    await saveLabel(getDb(), {
      runId,
      scorer: 'task_compliance',
      label: 'non_compliant',
      by: 'owner',
    })
    // The outcome is read again and leaves the person's label as it is.
    expect(await recordOutcomeLabels(getDb(), NOW)).toBe(0)
    expect(await outcomeRows()).toEqual([
      { runId, scorer: 'task_compliance', label: 'non_compliant', source: 'person' },
    ])
    const next = await requestCalibration(getDb(), {
      scorer: 'task_compliance',
      ...JUDGE,
      by: 'owner',
    })
    const [entry] = await getDb()
      .select()
      .from(scorerCalibrationResult)
      .where(eq(scorerCalibrationResult.calibrationId, next))
    expect(entry).toMatchObject({ runId, humanLabel: 'non_compliant' })
  })

  it('queues a first run once enough outcome labels exist, one of them a failure', async () => {
    for (let i = 1; i < CALIBRATION_MIN_LABELS; i++) await aReleasedTask(i)
    const current = () => JUDGE
    await recordOutcomeLabels(getDb(), NOW)
    expect(await queueStale(getDb(), current, NOW)).toBe(0)

    const sent = await aTask(100)
    const sentPass = await aPass(sent)
    await getDb()
      .insert(stageEvent)
      .values({
        taskId: sent,
        stage: 'intake',
        detail: { decision: 'request_changes', note: 'the acceptance is not met' },
        at: new Date(NOW.getTime() - HOUR / 2),
      })
    await recordOutcomeLabels(getDb(), NOW)
    expect((await outcomeRows()).find((r) => r.runId === sentPass)).toMatchObject({
      label: 'non_compliant',
      source: 'outcome',
    })
    expect(await queueStale(getDb(), current, NOW)).toBe(1)
    const runs = await getDb().select().from(scorerCalibration)
    expect(runs).toMatchObject([{ scorer: 'task_compliance', ...JUDGE }])
    const entries = await getDb().select().from(scorerCalibrationResult)
    expect(entries).toHaveLength(CALIBRATION_MIN_LABELS)
    // No change of the judge, no second run.
    expect(await queueStale(getDb(), current, NOW)).toBe(0)
  })

  it('queues no calibration for rework, computed from history, however many labels it holds (#1947)', async () => {
    const current = () => JUDGE
    const runs = []
    for (let i = 1; i <= CALIBRATION_MIN_LABELS; i++) runs.push(await aPass(await aTask(200 + i)))
    await getDb()
      .insert(scorerCalibrationLabel)
      .values(
        runs.map((runId, i) => ({
          runId,
          scorer: 'rework',
          label: i === 0 ? 'severe_avoidable_rework' : 'no_avoidable_rework',
          labelledBy: 'owner',
        })),
      )
    expect(await queueStale(getDb(), current, NOW)).toBe(0)
    expect(await getDb().select().from(scorerCalibration)).toEqual([])
  })

  it('takes no label of a person for rework, which has no judge to calibrate (#1947)', async () => {
    const runId = await aPass(await aTask(300))
    await expect(
      saveLabel(getDb(), { runId, scorer: 'rework', label: 'no_avoidable_rework', by: 'owner' }),
    ).rejects.toBeInstanceOf(LabelRefused)
  })
})

describe('the band an efficiency judge is shown (#1812)', () => {
  it("reads the role's mean and upper band over the period, and whether the pass ran out of time", async () => {
    const taskId = await aTask(1)
    for (let i = 0; i < 7; i++) await aPass(taskId, { costUsd: 1 + (i % 2) })
    // Another role, a conversation and a pass outside the period make no part of the builder's band.
    await aPass(taskId, { role: 'merger', costUsd: 50 })
    await aPass(taskId, { conversation: true, costUsd: 50 })
    await aPass(taskId, { costUsd: 50, at: new Date(NOW.getTime() - 60 * 24 * HOUR) })
    const last = await aPass(taskId, { costUsd: 1 })

    const band = await passBandOf(getDb(), last, NOW)
    expect(band).toMatchObject({ role: 'builder', outOfTime: false })
    expect(band?.cost?.mean).toBeCloseTo(11 / 8)
    expect(band?.cost?.upper).toBeGreaterThan(band!.cost!.mean)
    expect(band?.steps).toEqual({ mean: 2, upper: 2 })

    await getDb()
      .insert(stageEvent)
      .values({
        taskId,
        stage: 'failed',
        detail: { error: 'the agent did not finish: it timed out after 40 minutes' },
        at: new Date(NOW.getTime() - HOUR / 2),
      })
    expect((await passBandOf(getDb(), last, NOW))?.outOfTime).toBe(true)
  })

  it('gives no band for a pass with no task, and says when the role has too few passes', async () => {
    expect(await passBandOf(getDb(), 999, NOW)).toBeUndefined()
    const only = await aPass(await aTask(1), { costUsd: 1 })
    expect(await passBandOf(getDb(), only, NOW)).toMatchObject({
      role: 'builder',
      cost: undefined,
      steps: undefined,
    })
  })
})
