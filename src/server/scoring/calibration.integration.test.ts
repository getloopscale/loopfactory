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

describe('the passes offered for a label (#1235)', () => {
  it('puts the passes that went badly first, with what went badly, and keeps a labelled one', async () => {
    const calm = await aPass(await aTask(1))
    const rough = await aTask(2)
    const reworked = await aPass(rough, { attempt: 2, ok: false })
    for (let i = 0; i < 3; i++) await aPass(rough, { role: 'reviewer' })
    await getDb()
      .insert(stageEvent)
      .values({
        taskId: rough,
        stage: 'failed',
        detail: { error: 'no time left for the review: 2 minutes' },
      })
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
      runId: reworked,
      signals: ['rework', 'error', 'review_rounds', 'out_of_time'],
    })
    expect(rest.map((c) => c.runId)).toContain(calm)
    expect(rest).toHaveLength(5)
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
