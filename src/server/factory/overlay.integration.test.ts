import { eq } from 'drizzle-orm'
import { saveConfiguration } from '../panel/repository-configuration'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { beforeAll, beforeEach, afterAll, it, expect } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { overlayAdjustment, repository } from '../db/schema'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { evaluateConfiguration, finishCheck, measured } from '../evals/configuration-check'
import { measureAdjustments, ownerAdjustment, proposeAdjustment } from './overlay-store'
import { sample } from '../metrics/overlay-measure'
import { loadRepoConfig } from './repo-config'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate repository,ingress,task,setting,agent_setting_change restart identity cascade',
  )
  await getDb()
    .insert(repository)
    .values(['a/b', 'a/c', FACTORY_REPOSITORY].map((fullName) => ({ fullName, enabled: true })))
})
afterAll(() => getStorageManager().dispose())

const proposal = {
  action: 'propose',
  mode: 'auto',
  reason: 'Avoid repeated rework',
  evidence: { tasks: [], findings: [] },
  change: { instructions: { builder: 'Run the narrow tests.' } },
} as const
const propose = (name = 'a/b', change: Record<string, unknown> = proposal.change) =>
  proposeAdjustment(getDb(), name, 'specialist', {
    ...proposal,
    evidence: { tasks: [], findings: [] },
    change,
  })
const owner = (id: number, action: 'apply' | 'undo', name = 'a/b') =>
  ownerAdjustment(getDb(), name, { id, action })
const config = async () => (await loadRepoConfig(getDb(), 'A/B')).overlay

it('records refusal for removing a check for either proposer', async () => {
  for (const proposer of ['person', 'specialist'] as const) {
    const row = await proposeAdjustment(getDb(), 'a/b', proposer, {
      ...proposal,
      change: { checks: [] },
      evidence: { tasks: [], findings: [] },
    })
    expect(row).toMatchObject({
      proposer,
      state: 'refused',
      reason: proposal.reason,
      outcome: expect.stringMatching(/remove/),
    })
  }
  expect(await config()).toBeUndefined()
})

it('requires owner approval in trial, serializes applications and refuses foreign or repeated undo', async () => {
  const trial = await ownerAdjustment(getDb(), 'a/b', {
    ...proposal,
    mode: 'trial',
    evidence: { tasks: [], findings: [] },
  })
  expect(trial.state).toBe('proposed')
  expect(await config()).toBeUndefined()
  await owner(trial.id, 'apply')
  expect(await config()).toEqual(proposal.change)
  expect((await propose('a/b', { costLimitUsd: 1 })).state).toBe('proposed')
  await expect(owner(trial.id, 'undo', 'a/c')).rejects.toThrow(/Unknown/)
  await owner(trial.id, 'undo')
  await expect(owner(trial.id, 'undo')).rejects.toThrow(/not active/)
})

it('requires a passing measured factory evaluation and then an explicit owner action', async () => {
  const db = getDb()
  let id = 0
  const row = await proposeAdjustment(
    db,
    FACTORY_REPOSITORY,
    'specialist',
    { ...proposal, evidence: { tasks: [], findings: [] } },
    async (revision) => (id = revision),
  )
  expect(row.state).toBe('proposed')
  expect(row.revisionId).toBe(id)
  await expect(owner(row.id, 'apply', FACTORY_REPOSITORY)).rejects.toThrow(/evals:check/)
  expect(
    await evaluateConfiguration(db, id, (revision, digest) => measured(db, revision, digest)),
  ).toBe(true)
  expect((await loadRepoConfig(db, FACTORY_REPOSITORY)).overlay).toBeUndefined()
  await owner(row.id, 'apply', FACTORY_REPOSITORY)
  expect((await loadRepoConfig(db, FACTORY_REPOSITORY)).overlay).toEqual(proposal.change)
})

async function cohort(offset: number, red: boolean, repo = 'a/b') {
  await getPool().query(
    `with i as (
    insert into ingress(delivery_id,event,payload,outcome,code,reason) values ($1,'issues','{}','task_created','issue_labeled','r') returning id
  ), t as (insert into task(ingress_id,repository,issue_number,issue_title,stage,created_at)
    select i.id,$2,n+$3,'test','failed',now()+($4::int * interval '1 day') from i,generate_series(1,10) n returning id)
    insert into evidence(task_id,name,command,sha,exit_code,timed_out,passed,output,duration_ms)
    select id,'test','npm test','abc',1,false,$5,'',1 from t`,
    [repo + offset, repo, offset, offset ? 1 : -1, !red],
  )
}
it.each([true, false])(
  'measures only this project and rolls back exactly once when red increases (%s)',
  async (red) => {
    await cohort(0, false)
    const row = await propose()
    await cohort(10, true, 'a/c')
    await measureAdjustments(getDb())
    expect(await config()).toEqual(proposal.change)
    await cohort(10, red)
    await measureAdjustments(getDb())
    await measureAdjustments(getDb())
    const [result] = await getDb().select().from(overlayAdjustment)
    expect(result).toMatchObject({
      id: row.id,
      state: red ? 'undone' : 'kept',
      before: { red: 0 },
      after: { red: red ? 1 : 0 },
      outcome: expect.any(String),
    })
    expect(await config()).toEqual(red ? undefined : proposal.change)
    if (!red) {
      await propose('a/b', { costLimitUsd: 1 })
      await owner(row.id, 'undo')
      expect(await config()).toEqual({ costLimitUsd: 1 })
    }
  },
)

it('refuses an unmeasured factory candidate and rejects a stale successful receipt', async () => {
  const db = getDb()
  const submit = () =>
    proposeAdjustment(
      db,
      FACTORY_REPOSITORY,
      'person',
      { ...proposal, evidence: { tasks: [], findings: [] } },
      async () => {},
    )
  const stale = await submit()
  expect(await evaluateConfiguration(db, stale.revisionId!, async () => {})).toBe(false)
  expect((await db.select().from(overlayAdjustment))[0].state).toBe('refused')
  const row = await submit()
  await evaluateConfiguration(db, row.revisionId!, (id, digest) => measured(db, id, digest))
  await getPool().query("insert into setting(key,value) values('agent.builder','codex')")
  await expect(owner(row.id, 'apply', FACTORY_REPOSITORY)).rejects.toThrow(/evals:check/)
  expect((await loadRepoConfig(db, FACTORY_REPOSITORY)).instructions).toBeUndefined()
})

it('serializes concurrent proposals and revalidates a stale approval', async () => {
  const a = await ownerAdjustment(getDb(), 'a/b', {
    ...proposal,
    mode: 'trial',
    evidence: { tasks: [], findings: [] },
  })
  await cohort(0, false)
  const competing = await Promise.all([propose(), propose('a/b', { costLimitUsd: 1 })])
  expect(competing.map((r) => r.state).sort()).toEqual(['applied', 'proposed'])
  await cohort(10, false)
  await measureAdjustments(getDb())
  await expect(owner(a.id, 'apply')).rejects.toThrow(/stale/)
})

it('restores an owner instruction through the existing revision history', async () => {
  await saveConfiguration(
    getDb(),
    { section: 'instructions', repository: 'a/b', expected: 0, value: { builder: 'manual' } },
    async () => {},
  )
  const [row] = await getDb().select().from(overlayAdjustment)
  expect(row).toMatchObject({ state: 'kept', proposer: 'person' })
  expect((await owner(row.id, 'undo')).state).toBe('undone')
  expect((await loadRepoConfig(getDb(), 'a/b')).instructions).toEqual({})
})

it('counts real releases, human decisions and repeated send-backs once per task and sums reported passes', async () => {
  await cohort(0, false)
  await getPool().query(`
    update task set stage='released' where id<=4;
    insert into delivery(task_id,kind,tag,url,sha,actor) select id,'release','v1','url','sha',case when id=2 then 'human' else 'factory' end from task where id<=3;
    insert into decision(task_id,kind,note) values(1,'release','agent:coordinator'),(3,'approve','owner');
    insert into stage_event(task_id,stage,detail) values(5,'intake','{"decision":"request_changes"}'),(5,'intake','{"decision":"request_changes"}'),(6,'intake','{"decision":"request_changes","withdrawn":true}');
    insert into agent_run(task_id,role,harness,attempt,duration_ms,ok,cost_usd) select id,'builder','fake',1,10,true,1 from task;
    insert into agent_run(task_id,role,harness,attempt,duration_ms,ok,cost_usd) values (1,'reviewer','fake',1,10,true,9)
  `)
  const before = await sample(getDb(), 'a/b', new Date(), 'before')
  expect(before.tasks).toHaveLength(9)
  expect(before.tasks).not.toContain(4)
  expect(before).toMatchObject({ released: 1 / 9, sentBack: 1 / 9, cost: 2 })
})

const lint = { name: 'lint', command: 'npm run lint' }
const checkProposal = {
  ...proposal,
  evidence: { tasks: [], findings: [] },
  change: { addChecks: [lint] },
}
it.each([{ recipe: { checks: [lint], egress: [] } }, { checks: [lint] }])(
  'refuses collisions with inherited checks %j',
  async (inheritance) => {
    const row = await proposeAdjustment(
      getDb(),
      'a/b',
      'specialist',
      checkProposal,
      undefined,
      undefined,
      async () => inheritance,
    )
    expect(row).toMatchObject({ state: 'refused', outcome: expect.stringMatching(/lint/) })
    expect(await config()).toBeUndefined()
  },
)
it('checks the live recipe again before approving a trial', async () => {
  const row = await proposeAdjustment(
    getDb(),
    'a/b',
    'person',
    { ...checkProposal, mode: 'trial' },
    undefined,
    undefined,
    async () => ({}),
  )
  const result = await ownerAdjustment(
    getDb(),
    'a/b',
    { action: 'apply', id: row.id },
    undefined,
    async () => ({ recipe: { checks: [lint], egress: [] } }),
  )
  expect(result).toMatchObject({ state: 'refused', outcome: expect.stringMatching(/lint/) })
  expect(await config()).toBeUndefined()
})
it('refuses a stored approval after its recipe disappears', async () => {
  await getPool().query(`update repository set approved_recipe_egress='["old.org"]'`)
  const row = await proposeAdjustment(
    getDb(),
    'a/b',
    'specialist',
    { ...checkProposal, change: { egress: ['old.org'] } },
    undefined,
    undefined,
    async () => ({}),
  )
  expect(row).toMatchObject({ state: 'refused', outcome: expect.stringMatching(/recipe/i) })
})

it('lets the owner keep a cold-start adjustment without inventing an automatic verdict', async () => {
  const row = await propose()
  await cohort(10, false)
  await getPool().query('update task set created_at=now()')
  await measureAdjustments(getDb())
  expect((await getDb().select().from(overlayAdjustment))[0].state).toBe('applied')
  expect((await ownerAdjustment(getDb(), 'a/b', { action: 'keep', id: row.id })).state).toBe('kept')
  const next = await propose('a/b', { costLimitUsd: 2 })
  expect(next.state).toBe('applied')
  expect(next.before?.tasks).toHaveLength(10)
  expect(await config()).toEqual({ ...proposal.change, costLimitUsd: 2 })
  await expect(ownerAdjustment(getDb(), 'a/b', { action: 'keep', id: next.id })).rejects.toThrow()
})

it('counts only delivered owner guidance as intervention among messages', async () => {
  await cohort(0, false)
  await getPool().query(`
 update task set stage='released';
 insert into delivery(task_id,kind,tag,url,sha,actor) select id,'release','v1','url','sha','factory' from task;
 insert into agent_message(task_id,author,text,mode,delivery) values
 (1,'owner','help','guide','delivered'),(2,'owner','ask','ask','delivered'),
 (3,'owner','missed','guide','failed'),(4,'owner','next','guide','pending')`)
  expect((await sample(getDb(), 'a/b', new Date(), 'before')).released).toBe(0.9)
})

it('retains a successful evaluation through redelivery before owner approval', async () => {
  const db = getDb()
  const row = await proposeAdjustment(
    db,
    FACTORY_REPOSITORY,
    'specialist',
    { ...proposal, evidence: { tasks: [], findings: [] } },
    async () => {},
  )
  const id = row.revisionId!
  await evaluateConfiguration(db, id, (n, digest) => measured(db, n, digest))
  await finishCheck(db, id, false)
  expect((await db.select().from(overlayAdjustment))[0].state).toBe('proposed')
  expect((await loadRepoConfig(db, FACTORY_REPOSITORY)).overlay).toBeUndefined()
  expect((await owner(row.id, 'apply', FACTORY_REPOSITORY)).state).toBe('applied')
})

it.each(['a/b', FACTORY_REPOSITORY])(
  'undoes an older builder edit independently of a reviewer edit on %s',
  async (name) => {
    const db = getDb()
    const evaluate = async (id: number) =>
      evaluateConfiguration(db, id, (n, digest) => measured(db, n, digest))
    const save = async (expected: number, value: { builder: string; reviewer?: string }) => {
      const row = await saveConfiguration(
        db,
        { section: 'instructions', repository: name, expected, value },
        async () => {},
      )
      if (row.state === 'pending') await evaluate(row.id)
      return row.id
    }
    const id = await save(0, { builder: 'first' })
    await save(id, { builder: 'first', reviewer: 'later' })
    const [first] = await db
      .select()
      .from(overlayAdjustment)
      .where(eq(overlayAdjustment.revisionId, id))
    let queued = 0
    await ownerAdjustment(db, name, { action: 'undo', id: first.id }, async (n) => (queued = n))
    if (name === FACTORY_REPOSITORY) {
      expect(queued).toBeGreaterThan(0)
      expect((await loadRepoConfig(db, name)).instructions?.builder).toBe('first')
      await evaluate(queued)
    }
    expect((await loadRepoConfig(db, name)).instructions).toEqual({ reviewer: 'later' })
    expect(
      (await db.select().from(overlayAdjustment).where(eq(overlayAdjustment.id, first.id)))[0]
        .state,
    ).toBe('undone')
  },
)
it('refuses to reverse an edit over a later change to the same role', async () => {
  const db = getDb()
  const save = (expected: number, builder: string) =>
    saveConfiguration(
      db,
      { section: 'instructions', repository: 'a/b', expected, value: { builder } },
      async () => {},
    )
  const first = await save(0, 'first')
  await save(first.id, 'later')
  const [row] = await db
    .select()
    .from(overlayAdjustment)
    .where(eq(overlayAdjustment.revisionId, first.id))
  await expect(owner(row.id, 'undo')).rejects.toThrow(/conflicts.*builder/)
  expect((await loadRepoConfig(db, 'a/b')).instructions).toEqual({ builder: 'later' })
})

it('refuses a check adjustment when inherited checks cannot be verified', async () => {
  const row = await proposeAdjustment(
    getDb(),
    'a/b',
    'specialist',
    checkProposal,
    undefined,
    undefined,
    async () => {
      throw new Error('private provider details')
    },
  )
  expect(row).toMatchObject({ state: 'refused', outcome: expect.stringMatching(/recipe/i) })
  expect(row.outcome).not.toContain('private provider')
  expect(await config()).toBeUndefined()
})
it('does not undo a newer manual instruction that happens to reuse the same text', async () => {
  const db = getDb()
  const save = (expected: number, builder: string) =>
    saveConfiguration(
      db,
      { section: 'instructions', repository: 'a/b', expected, value: { builder } },
      async () => {},
    )
  const first = await save(0, 'first')
  const later = await save(first.id, 'later')
  await save(later.id, 'first')
  const [row] = await db
    .select()
    .from(overlayAdjustment)
    .where(eq(overlayAdjustment.revisionId, first.id))
  await expect(owner(row.id, 'undo')).rejects.toThrow(/conflict/)
  expect((await loadRepoConfig(db, 'a/b')).instructions).toEqual({ builder: 'first' })
})

async function keepChange(change: Record<string, unknown>) {
  const row = await propose('a/b', change)
  await ownerAdjustment(getDb(), 'a/b', { action: 'keep', id: row.id })
  return row
}

it.each([
  [{ costLimitUsd: 3 }, { costLimitUsd: 4 }],
  [{ runLimitMinutes: 80 }, { runLimitMinutes: 90 }],
  [{ skills: ['builder'] }, { skills: ['planner'] }],
  [{ fixes: ['npm run fix'] }, { fixes: ['npm run other'] }],
])('protects a repeated value through automatic rollback of %j', async (first, middle) => {
  const old = await keepChange(first)
  const prior = await keepChange(middle)
  await cohort(0, false)
  const newest = await propose('a/b', first)
  await expect(owner(old.id, 'undo')).rejects.toThrow(/conflict/i)
  expect(await config()).toEqual(first)
  await cohort(10, true)
  await measureAdjustments(getDb())
  const [decided] = await getDb()
    .select()
    .from(overlayAdjustment)
    .where(eq(overlayAdjustment.id, newest.id))
  expect(decided).toMatchObject({
    state: 'undone',
    before: { red: 0 },
    after: { red: 1 },
    outcome: 'more red checks',
  })
  expect(await config()).toEqual(middle)
  await owner(prior.id, 'undo')
  await owner(old.id, 'undo')
  expect(await config()).toBeUndefined()
  expect((await propose()).state).toBe('applied')
})

it('refuses an older trial when newer active adjustments returned to its original value', async () => {
  await keepChange({ costLimitUsd: 3 })
  const trial = await ownerAdjustment(getDb(), 'a/b', {
    ...proposal,
    evidence: { tasks: [], findings: [] },
    mode: 'trial',
    change: { costLimitUsd: 4 },
  })
  await keepChange({ costLimitUsd: 4 })
  await keepChange({ costLimitUsd: 3 })
  await expect(owner(trial.id, 'apply')).rejects.toThrow(/stale/i)
  expect(await config()).toEqual({ costLimitUsd: 3 })
})

it('does not measure an egress proposal already granted by the live recipe', async () => {
  await getPool().query(`update repository set approved_recipe_egress='["approved.org"]'`)
  const row = await proposeAdjustment(
    getDb(),
    'a/b',
    'person',
    { ...checkProposal, change: { egress: ['approved.org'] } },
    undefined,
    undefined,
    async () => ({ recipe: { egress: ['approved.org'] } }),
  )
  expect(row).toMatchObject({ state: 'refused', outcome: expect.stringMatching(/nothing/) })
  expect((await propose()).state).toBe('applied')
})
