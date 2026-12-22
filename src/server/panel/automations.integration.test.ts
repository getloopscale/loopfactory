import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentRun,
  coordinatorAction,
  dogfoodRound,
  improverDecision,
  ingress,
  knowledgeCuration,
  repository,
  schedulerDecision,
  scorerVerdict,
  selfDeploy,
  setting,
  task,
} from '../db/schema'
import { SETTINGS_KEY } from '../scoring/settings-store'

import { readAutomationFacts } from './automations'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    `truncate table coordinator_action, scheduler_decision, improver_decision, knowledge_curation,
       dogfood_finding, dogfood_journey, dogfood_round, scorer_verdict, self_deploy, agent_run, task, ingress, repository
       restart identity cascade`,
  )
  await getDb().delete(setting).where(eq(setting.key, SETTINGS_KEY))
})
afterAll(() => getStorageManager().dispose())

// The newest row is inserted between two older ones, so a read that ordered by id, either way, or took the first
// row, would pick an older one.
const NEWER = new Date('2026-12-02T10:00:00Z')
const OLDER = new Date('2026-12-01T10:00:00Z')
const OLDEST = new Date('2026-11-30T10:00:00Z')

async function seedTask(n: number): Promise<number> {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `auto-${n}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({ ingressId: i.id, repository: 'o/app', issueNumber: n, issueTitle: 'x' })
    .returning({ id: task.id })
  return t.id
}

async function seedRun(taskId: number): Promise<number> {
  const [run] = await getDb()
    .insert(agentRun)
    .values({ taskId, role: 'builder', harness: 'claude', attempt: 1, durationMs: 1, ok: true })
    .returning({ id: agentRun.id })
  return run.id
}

describe('readAutomationFacts (#1099)', () => {
  it('answers no decision, no override and no saved mode on an empty database', async () => {
    expect(await readAutomationFacts(getDb())).toEqual({
      savedSelfImprovementMode: undefined,
      releaseOverrides: 0,
      latest: {
        coordinator_action: null,
        scheduler_decision: null,
        improver_decision: null,
        knowledge_curation: null,
        dogfood_round: null,
        scorer_verdict: null,
        self_deploy: null,
      },
    })
  })

  it('takes the newest row of each table by its time, not by its id', async () => {
    const db = getDb()
    const first = await seedTask(1)
    const second = await seedTask(2)
    const third = await seedTask(3)
    await db.insert(coordinatorAction).values({
      taskId: third,
      exceptionKind: 'checks_red',
      headSha: 'c',
      action: 'escalate',
      reason: 'older',
      outcome: 'applied',
      at: OLDER,
    })
    await db.insert(schedulerDecision).values({
      taskId: third,
      kind: 'readiness',
      mode: 'trial',
      head: 'p',
      detail: {},
      createdAt: OLDER,
    })
    await db.insert(improverDecision).values({
      repository: 'o/older',
      kind: 'stale_doc',
      mode: 'trial',
      outcome: 'skipped',
      reason: 'older',
      createdAt: OLDER,
    })
    await db.insert(coordinatorAction).values([
      {
        taskId: second,
        exceptionKind: 'checks_red',
        headSha: 'b',
        action: 'send_back',
        reason: 'newer',
        outcome: 'applied',
        at: NEWER,
      },
      {
        taskId: first,
        exceptionKind: 'checks_red',
        headSha: 'a',
        action: 'escalate',
        reason: 'older',
        outcome: 'applied',
        at: OLDEST,
      },
    ])
    await db.insert(schedulerDecision).values([
      { taskId: second, kind: 'order', mode: 'auto', head: 'n', detail: {}, createdAt: NEWER },
      { taskId: first, kind: 'readiness', mode: 'trial', head: 'o', detail: {}, createdAt: OLDEST },
    ])
    await db.insert(improverDecision).values([
      {
        repository: 'o/new',
        kind: 'missing_test',
        mode: 'auto',
        outcome: 'proposed',
        reason: 'newer',
        createdAt: NEWER,
      },
      {
        repository: 'o/old',
        kind: 'stale_doc',
        mode: 'trial',
        outcome: 'skipped',
        reason: 'older',
        createdAt: OLDEST,
      },
    ])
    const curation = { knowledgeRepository: 'o/k', detail: {}, mode: 'auto' as const }
    await db.insert(knowledgeCuration).values({
      ...curation,
      repository: 'o/older',
      action: 'keep',
      groupKey: 'p',
      status: 'recorded',
      createdAt: OLDER,
    })
    await db.insert(knowledgeCuration).values([
      {
        ...curation,
        repository: 'o/new',
        action: 'merge',
        groupKey: 'n',
        status: 'pending',
        createdAt: NEWER,
      },
      {
        ...curation,
        repository: 'o/old',
        action: 'keep',
        groupKey: 'o',
        status: 'recorded',
        createdAt: OLDEST,
      },
    ])
    await db.insert(dogfoodRound).values({
      repository: 'o/f',
      tag: 'v0',
      sha: 'p',
      mode: 'trial',
      state: 'found',
      startedAt: OLDER,
    })
    await db.insert(dogfoodRound).values([
      { repository: 'o/f', tag: 'v2', sha: 'n', mode: 'auto', state: 'passed', startedAt: NEWER },
      { repository: 'o/f', tag: 'v1', sha: 'o', mode: 'trial', state: 'found', startedAt: OLDEST },
    ])
    const verdict = {
      judged: true,
      failed: false,
      reason: 'r',
      judgeModel: 'm',
      outcome: 'judged' as const,
    }
    await db.insert(scorerVerdict).values({
      ...verdict,
      runId: await seedRun(third),
      taskId: third,
      scorer: 'task_compliance',
      role: 'builder',
      label: 'partial',
      createdAt: OLDER,
    })
    await db.insert(scorerVerdict).values([
      {
        ...verdict,
        runId: await seedRun(second),
        taskId: second,
        scorer: 'efficiency',
        role: 'builder',
        label: 'efficient',
        createdAt: NEWER,
      },
      {
        ...verdict,
        runId: await seedRun(first),
        taskId: first,
        scorer: 'verbosity',
        role: 'reviewer',
        label: 'verbose',
        createdAt: OLDEST,
      },
    ])
    await db.insert(selfDeploy).values({
      tag: 'v3',
      mode: 'auto',
      outcome: 'deployed',
      reason: 'older',
      createdAt: OLDER,
    })
    await db.insert(selfDeploy).values([
      { tag: 'v4', mode: 'trial', outcome: 'held', reason: 'newer', createdAt: NEWER },
      { tag: 'v2', mode: 'auto', outcome: 'failed', reason: 'oldest', createdAt: OLDEST },
    ])

    const { latest } = await readAutomationFacts(db)

    const at = NEWER.toISOString()
    expect(latest).toEqual({
      coordinator_action: {
        table: 'coordinator_action',
        at,
        summary: `send_back · checks_red · applied · task ${second}`,
        reason: 'newer',
      },
      scheduler_decision: {
        table: 'scheduler_decision',
        at,
        summary: `order · auto · task ${second}`,
      },
      improver_decision: {
        table: 'improver_decision',
        at,
        summary: 'proposed · auto · o/new · missing_test',
        reason: 'newer',
      },
      knowledge_curation: {
        table: 'knowledge_curation',
        at,
        summary: 'merge · auto · pending · o/new',
      },
      dogfood_round: { table: 'dogfood_round', at, summary: 'v2 · auto · passed · o/f' },
      scorer_verdict: {
        table: 'scorer_verdict',
        at,
        summary: 'efficiency · builder · efficient',
      },
      self_deploy: { table: 'self_deploy', at, summary: 'held · trial · v4', reason: 'newer' },
    })
  })

  it('counts only the enabled repositories that choose their own release mode', async () => {
    await getDb()
      .insert(repository)
      .values([
        { fullName: 'o/own', enabled: true, releaseMode: 'auto' },
        { fullName: 'o/manual', enabled: true, releaseMode: 'manual' },
        { fullName: 'o/off', enabled: false, releaseMode: 'auto' },
        { fullName: 'o/plain', enabled: true },
      ])
    expect((await readAutomationFacts(getDb())).releaseOverrides).toBe(2)
  })

  it('reads the self-improvement mode the owner saved', async () => {
    await getDb()
      .insert(setting)
      .values({ key: SETTINGS_KEY, value: JSON.stringify({ mode: 'off' }) })
    expect((await readAutomationFacts(getDb())).savedSelfImprovementMode).toBe('off')
  })
})
