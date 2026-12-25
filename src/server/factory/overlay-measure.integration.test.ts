import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { beforeAll, afterAll, it, expect } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  overlayAdjustment,
  agentRun,
  ingress,
  task,
  stageEvent,
  evidence,
  decision,
} from '../db/schema'
import { proposeAdjustment, measureOverlays } from './overlay-store'
import { activeConfiguration } from './role-instructions'
import { WINDOW } from './overlay-measure'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())
it.each([
  { worse: true, history: WINDOW, split: false },
  { worse: false, history: WINDOW, split: false },
  { worse: false, history: WINDOW, split: true },
  { worse: true, history: 2, split: false },
])(
  'measures only subsequent tasks on this repository (regression $worse, history $history, split $split)',
  async ({ worse, history, split }) => {
    await getPool().query(
      "truncate repository,ingress restart identity cascade; insert into repository(full_name) values ('o/r')",
    )
    const db = getDb()
    const [entry] = await db
      .insert(ingress)
      .values({
        deliveryId: 'sample',
        event: 'issues',
        payload: {},
        outcome: 'task_created',
        code: 'issue_labeled',
        reason: 'test',
      })
      .returning()
    async function add(issueNumber: number, after: boolean, repository = 'o/r') {
      const [row] = await db
        .insert(task)
        .values({
          ingressId: entry.id,
          repository,
          issueNumber,
          issueTitle: 'example',
          stage: 'released',
          createdAt: new Date(Date.now() + (after ? 1000 : -1000)),
        })
        .returning()
      const taskId = row.id
      await db.insert(stageEvent).values({ taskId, stage: 'released', detail: { tag: 'v1.0.0' } })
      const passes = split && !after ? 10 : 1
      for (let attempt = 1; attempt <= passes; attempt++)
        await db.insert(agentRun).values({
          taskId,
          role: 'builder',
          harness: 'fake',
          attempt,
          durationMs: 10,
          ok: true,
          costUsd: after && worse ? 2 : 1 / passes,
        })
      if (worse && issueNumber === WINDOW) {
        await db.insert(evidence).values({
          taskId,
          name: 'test',
          command: 'test',
          sha: 'head',
          passed: false,
          timedOut: false,
          exitCode: 1,
          output: 'red',
          durationMs: 1,
        })
        await db
          .insert(stageEvent)
          .values({ taskId, stage: 'intake', detail: { decision: 'request_changes' } })
        await db.insert(decision).values({ taskId, kind: 'request_changes' })
      }
    }
    for (let i = 0; i < history; i++) await add(i, false)
    const proposal = await proposeAdjustment(
      db,
      {
        repository: 'o/r',
        mode: 'auto',
        change: { kind: 'instruction', role: 'builder', text: 'Use lint' },
        why: 'quality',
        evidence: ['task 1'],
      },
      { proposer: 'person', identity: 'owner' },
    )
    expect(proposal.before).toMatchObject({ costUsd: 1, autonomous: 1, red: 0, sentBack: 0 })
    expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({ builder: 'Use lint' })
    const waiting = await proposeAdjustment(
      db,
      {
        repository: 'o/r',
        mode: 'auto',
        why: 'budget',
        evidence: [],
        change: { kind: 'costLimitUsd', value: 2 },
      },
      { proposer: 'person', identity: 'owner' },
    )
    expect(waiting.state).toBe('proposed')
    await add(WINDOW, true, 'other/project')
    for (let i = WINDOW; i < 2 * WINDOW - 1; i++) await add(i, true)
    await measureOverlays(db)
    expect((await db.select().from(overlayAdjustment).orderBy(overlayAdjustment.id))[0].state).toBe(
      'applied',
    )
    await add(2 * WINDOW, true)
    await measureOverlays(db)
    const [measured, next] = await db.select().from(overlayAdjustment).orderBy(overlayAdjustment.id)
    expect(next.state).toBe(history < WINDOW ? 'proposed' : 'applied')
    if (history < WINDOW) {
      expect(measured).toMatchObject({
        state: 'applied',
        decidedAt: null,
        reason: null,
      })
      expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({ builder: 'Use lint' })
      return
    }
    if (!worse) {
      expect(measured).toMatchObject({
        state: 'kept',
        after: { costUsd: 1, red: 0, sentBack: 0, autonomous: 1 },
      })
      expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({ builder: 'Use lint' })
      return
    }
    expect(measured).toMatchObject({
      state: 'undone',
      reason: expect.stringMatching(/failed checks/),
      after: { costUsd: 2, red: 0.1, sentBack: 0.1, autonomous: 0.9 },
    })
    expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({})
  },
)
