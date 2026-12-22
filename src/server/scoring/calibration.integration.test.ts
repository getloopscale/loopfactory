import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentEvent,
  agentRun,
  ingress,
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
  requestCalibration,
  saveLabel,
} from './calibration-store'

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
    const message = await evidenceOf(getDb(), runId, 'verbosity')
    expect(message).toContain('Scorer: verbosity')
    expect(message).toContain('[1] message: starting')
    expect(await evidenceOf(getDb(), runId, 'taste')).toBeUndefined()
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

  it('refuses a scorer with nothing labelled', async () => {
    await expect(
      requestCalibration(getDb(), {
        scorer: 'verbosity',
        judgeModel: 'm',
        fingerprint: 'f',
        by: 'owner',
      }),
    ).rejects.toBeInstanceOf(NothingLabelled)
  })
})
