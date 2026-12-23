import type { Proposal } from '../../shared/overlay'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  ingress,
  task,
  agentRun,
  overlayAdjustment,
  repository,
  delivery,
  decision,
  stageEvent,
  evidence,
} from '../db/schema'
import { propose, measureAdjustments } from '../overlay/store'
import { eq } from 'drizzle-orm'
import { loadRepoConfig } from '../factory/repo-config'
import { WINDOW, sample } from './measure'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table review, stage_event, agent_run, finding, review_pattern, metric_point, task, ingress, repository restart identity cascade',
  )
  await getDb()
    .insert(repository)
    .values([
      { fullName: 'paulo/app', enabled: true },
      { fullName: 'paulo/other', enabled: true },
    ])
})
afterAll(() => getStorageManager().dispose())

const name = 'paulo/app'
const proposal: Proposal = {
  proposer: 'specialist',
  specialist: 'builder',
  mode: 'auto',
  reason: 'Repeated finding',
  change: { instructions: { builder: 'Use fixtures' } },
  evidence: { tasks: [1], findings: [] },
}
let seeded = 0

async function seedTask(repo: string): Promise<number> {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `detail-${++seeded}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: repo,
      issueNumber: seeded,
      issueTitle: `Issue ${seeded}`,
    })
    .returning({ id: task.id })
  return t.id
}

const pass = (
  taskId: number,
  costUsd: number | null,
  role: 'builder' | 'reviewer' = 'builder',
) => ({
  taskId,
  role,
  harness: 'claude',
  attempt: 1,
  costUsd,
  durationMs: 1000,
  ok: true,
})

async function finished(repo: string, cost: number) {
  const id = await seedTask(repo)
  await getDb().insert(agentRun).values(pass(id, cost))
  await getDb().update(task).set({ stage: 'failed' }).where(eq(task.id, id))
}
it.each(['undone', 'kept'])('settles the adjustment as %s only once', async (state) => {
  const db = getDb()
  await finished(name, 2)
  const before = await loadRepoConfig(db, name)
  await propose(db, name, proposal)
  await finished('paulo/other', 100)
  for (let i = 0; i < WINDOW - 1; i++) await finished(name, state === 'undone' ? 3 : 1)
  await measureAdjustments(db)
  expect((await db.select().from(overlayAdjustment))[0].state).toBe('applied')
  await finished(name, 2)
  await measureAdjustments(db)
  const [row] = await db.select().from(overlayAdjustment)
  expect(row.state).toBe(state)
  expect(row.baseline?.costUsd).toBe(2)
  expect(row.measured?.tasks).toHaveLength(WINDOW)
  expect(row.decision).toBeTruthy()
  const after = await loadRepoConfig(db, name)
  if (state === 'undone') expect(after).toStrictEqual(before)
  else expect(after.overlay?.instructions).toEqual(proposal.change.instructions)
  await measureAdjustments(db)
  expect(await db.select().from(overlayAdjustment)).toEqual([row])
})

it('counts each released task once, separates people from agents and excludes work already in flight', async () => {
  const db = getDb()
  const first = await seedTask(name)
  const second = await seedTask(name)
  const pending = await seedTask(name)
  for (const taskId of [first, second]) {
    await db.insert(delivery).values({
      taskId,
      kind: 'release',
      actor: 'agent:release',
      sha: 'aa',
      tag: 'v1',
      url: 'test',
    })
    await db.update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
  }
  await db.insert(decision).values([
    { taskId: first, kind: 'release', note: 'agent:release' },
    { taskId: second, kind: 'approve' },
  ])
  await db.insert(agentRun).values([pass(first, 1), pass(first, 2, 'reviewer'), pass(second, null)])
  await db.insert(stageEvent).values(
    [1, 2].map(() => ({
      taskId: second,
      stage: 'intake' as const,
      detail: { decision: 'request_changes' },
    })),
  )
  await db.insert(evidence).values({
    taskId: second,
    name: 'test',
    command: 'npm test',
    sha: 'aa',
    exitCode: 1,
    timedOut: false,
    passed: false,
    output: 'red',
    durationMs: 5,
  })
  expect(await sample(db, name)).toMatchObject({
    autonomous: 0.5,
    sentBack: 0.5,
    red: 0.5,
    costUsd: 3,
    unknownCosts: 1,
  })
  const row = await propose(db, name, proposal)
  await db.update(task).set({ stage: 'failed' }).where(eq(task.id, pending))
  expect((await sample(db, name, row.appliedAt!)).tasks).toEqual([])
})
