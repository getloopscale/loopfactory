import type { Proposal } from '../../shared/overlay'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  ingress,
  publication,
  question,
  task,
  agentRun,
  overlayAdjustment,
  repository,
  delivery,
  decision,
  stageEvent,
  evidence,
} from '../db/schema'
import {
  propose,
  measureAdjustments,
  manualEdit,
  ownerAction,
  overlayDetail,
} from '../overlay/store'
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
  expect(row.measured?.settlement).toEqual({
    state,
    reason: row.decision,
    at: row.endedAt!.toISOString(),
  })
  const after = await loadRepoConfig(db, name)
  if (state === 'undone') expect(after).toStrictEqual(before)
  else expect(after.overlay?.instructions).toEqual(proposal.change.instructions)
  await measureAdjustments(db)
  expect(await db.select().from(overlayAdjustment)).toEqual([row])
})

it('finishes the first window on a new project without claiming an improvement', async () => {
  const db = getDb()
  await propose(db, name, proposal)
  for (let i = 0; i < WINDOW - 1; i++) await finished(name, 1)
  await measureAdjustments(db)
  expect((await db.select().from(overlayAdjustment))[0].state).toBe('applied')
  await finished(name, 1)
  await measureAdjustments(db)
  const [row] = await db.select().from(overlayAdjustment)
  expect(row.state).toBe('kept')
  expect(row.decision).toMatch(/No completed tasks/)
  expect(row.baseline?.tasks).toEqual([])
  expect(row.measured?.tasks).toHaveLength(WINDOW)
  const next = await propose(db, name, { ...proposal, change: { costLimitUsd: 4 } })
  expect(next.state).toBe('applied')
  expect(next.baseline?.tasks).toHaveLength(WINDOW)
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

it('counts coordinator recovery as autonomous, ignores withdrawn work and detects CI handoffs', async () => {
  const db = getDb()
  const taskId = await seedTask(name)
  await db
    .insert(delivery)
    .values({ taskId, kind: 'release', actor: 'factory', sha: 'ab', tag: 'v1', url: 'test' })
  await db.update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
  await db.insert(stageEvent).values([
    { taskId, stage: 'handoff', detail: { cause: 'ci_red', reason: 'CI failed' } },
    { taskId, stage: 'intake', detail: { automatic: true, decision: 'retry' } },
  ])
  expect(await sample(db, name)).toMatchObject({ autonomous: 1, red: 1, sentBack: 0 })
  const [change] = await db.insert(decision).values({ taskId, kind: 'request_changes' }).returning()
  await db.insert(decision).values({ taskId, kind: 'withdrawn' })
  await db.insert(stageEvent).values({
    taskId,
    stage: 'intake',
    detail: { decision: 'request_changes', decisionId: change.id, withdrawn: true },
  })
  expect(await sample(db, name)).toMatchObject({ sentBack: 0, autonomous: 1 })
  await db
    .insert(stageEvent)
    .values({ taskId, stage: 'intake', detail: { decision: 'request_changes', automatic: true } })
  expect(await sample(db, name)).toMatchObject({ sentBack: 1, autonomous: 1 })
  await db
    .insert(question)
    .values({ taskId, body: '?', commentId: '1', costUsd: 0, answeredBy: 'agent[bot]' })
  expect((await sample(db, name)).autonomous).toBe(1)
  await db.update(question).set({ answeredBy: 'owner' }).where(eq(question.taskId, taskId))
  expect((await sample(db, name)).autonomous).toBe(0)
})
it('settles a regression around a newer owner edit and frees the next adjustment', async () => {
  const db = getDb()
  await finished(name, 1)
  await propose(db, name, { ...proposal, change: { ...proposal.change, runLimitMinutes: 80 } })
  await db.update(repository).set({ runLimitMinutes: 90 }).where(eq(repository.fullName, name))
  for (let i = 0; i < WINDOW; i++) await finished(name, 3)
  await measureAdjustments(db)
  const [row] = await db.select().from(overlayAdjustment)
  expect(row.state).toBe('undone')
  expect(row.decision).toMatch(/cost.*runLimitMinutes/)
  expect(await loadRepoConfig(db, name)).toMatchObject({
    overlay: undefined,
    runLimitMs: 90 * 60000,
  })
  expect((await propose(db, name, proposal)).state).toBe('applied')
})

it('sums the recorded charges before calculating cost per task', async () => {
  const db = getDb()
  const id = await seedTask(name)
  await db.insert(agentRun).values(Array.from({ length: 3 }, () => pass(id, 0.3333334)))
  await db.update(task).set({ stage: 'failed' }).where(eq(task.id, id))
  expect((await sample(db, name)).costUsd).toBe(1.0000002)
})

it.each([
  ['owner', { requestedBy: 'owner' }, 0],
  ['legacy owner', { note: 'The owner asked for the integration branch to be merged.' }, 0],
  ['coordinator', { note: 'merges workspace' }, 1],
  ['CI conflict', { note: 'merge a conflicting branch' }, 1],
  ['fixed base', { note: 'base is green' }, 1],
  ['automatic retry', { note: 'merge the base' }, 1],
] as const)(
  'classifies a merge-only intake from %s without counting builder rework',
  async (_, detail, autonomous) => {
    const db = getDb()
    const taskId = await seedTask(name)
    await db.insert(delivery).values({
      taskId,
      kind: 'release',
      actor: 'agent:release',
      sha: 'ab',
      tag: 'v1',
      url: 'test',
    })
    await db.update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
    await db.insert(stageEvent).values({
      taskId,
      stage: 'intake',
      detail: { decision: 'request_changes', automatic: true, mergeBase: true, ...detail },
    })
    expect(await sample(db, name)).toMatchObject({ autonomous, sentBack: 0 })
  },
)

it.each(['retry', 'publication', 'release claim'])(
  'waits for a pending %s in both windows',
  async (kind) => {
    const db = getDb()
    async function pending() {
      const taskId = await seedTask(name)
      if (kind === 'retry') {
        await db.update(task).set({ stage: 'failed' }).where(eq(task.id, taskId))
        await db.insert(stageEvent).values({ taskId, stage: 'failed', detail: { quota: true } })
      } else {
        await db.update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
        if (kind === 'publication') {
          await db.insert(stageEvent).values({ taskId, stage: 'released' })
          await db.insert(publication).values({
            taskId,
            repository: name,
            actor: 'factory',
            promotedSha: 'abc',
            releaseBranch: 'main',
          })
        }
      }
      return taskId
    }
    async function succeeded(taskId: number) {
      await db
        .update(publication)
        .set({ status: 'published' })
        .where(eq(publication.taskId, taskId))
      await db.update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
      await db
        .insert(delivery)
        .values({ taskId, kind: 'release', actor: 'factory', sha: 'abc', tag: 'v1', url: 'test' })
    }
    for (let i = 0; i < WINDOW; i++) await succeeded(await seedTask(name))
    const earlier = await pending()
    const row = await propose(db, name, proposal)
    expect(row.baseline?.tasks).toHaveLength(WINDOW)
    expect(row.baseline?.tasks).not.toContain(earlier)
    await succeeded(earlier)
    for (let i = 0; i < WINDOW - 1; i++) await succeeded(await seedTask(name))
    const last = await pending()
    await measureAdjustments(db)
    const read = async () => (await db.select().from(overlayAdjustment))[0]
    expect((await read()).state).toBe('applied')
    expect((await read()).measured?.tasks).toHaveLength(WINDOW - 1)
    await succeeded(last)
    await measureAdjustments(db)
    expect(await read()).toMatchObject({ state: 'kept', measured: { autonomous: 1 } })
    expect((await read()).measured?.tasks).toContain(last)
  },
)

it('skips a regressed adjustment when undoing later owner edits', async () => {
  const db = getDb()
  await finished(name, 1)
  await db.update(repository).set({ runLimitMinutes: 60 }).where(eq(repository.fullName, name))
  await propose(db, name, { ...proposal, change: { runLimitMinutes: 80 } })
  for (const runLimitMinutes of [90, 100]) {
    const [before] = await db.select().from(repository).where(eq(repository.fullName, name))
    const [after] = await db
      .update(repository)
      .set({ runLimitMinutes })
      .where(eq(repository.fullName, name))
      .returning()
    await manualEdit(db, before, after, 'Owner changed limit')
  }
  for (let i = 0; i < WINDOW; i++) await finished(name, 3)
  await measureAdjustments(db)
  const [adjustment, first, second] = await db
    .select()
    .from(overlayAdjustment)
    .orderBy(overlayAdjustment.id)
  expect(adjustment.state).toBe('undone')
  const limit = async () => (await loadRepoConfig(db, name)).runLimitMs
  expect(await limit()).toBe(100 * 60000)
  await ownerAction(db, name, second.id, 'undo')
  expect(await limit()).toBe(90 * 60000)
  await ownerAction(db, name, first.id, 'undo')
  expect(await limit()).toBe(60 * 60000)
})

it.each([true, false])(
  'retains the kept measurement after owner undo with baseline %s',
  async (hasBaseline) => {
    const db = getDb()
    if (hasBaseline) await finished(name, 2)
    const applied = await propose(db, name, proposal)
    for (let i = 0; i < WINDOW; i++) await finished(name, 1)
    await measureAdjustments(db)
    const [kept] = await db.select().from(overlayAdjustment)
    expect(kept.state).toBe('kept')
    expect(kept.decision).toMatch(hasBaseline ? /No measured outcome/ : /No completed tasks/)
    await ownerAction(db, name, applied.id, 'undo')
    const [project] = await db.select().from(repository).where(eq(repository.fullName, name))
    const [entry] = (await overlayDetail(db, project)).history
    expect(entry).toMatchObject({
      state: 'undone',
      decision: 'Undone by the owner',
      endedAt: expect.any(String),
      baseline: kept.baseline,
      measured: {
        ...kept.measured,
        settlement: {
          state: 'kept',
          reason: kept.decision,
          at: kept.endedAt!.toISOString(),
        },
      },
    })
    expect(project.overlay).toBeNull()
  },
)
