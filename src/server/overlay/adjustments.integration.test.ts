import { readFileSync } from 'node:fs'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { overlayAdjustment, repository } from '../db/schema'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { candidate, evaluateConfiguration, measured } from '../evals/configuration-check'
import { loadRepoConfig } from '../factory/repo-config'
import { ownerAction, propose } from './adjustments'
import { measureAdjustments } from './measure-store'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate repository,task,ingress,setting,agent_setting_change restart identity cascade',
  )
  await getPool().query(
    `insert into ingress(id,delivery_id,event,payload,outcome,code,reason) values(9001,'proof','issues','{}','task_created','issue_labeled','r')`,
  )
  await getPool().query(
    `insert into task(id,ingress_id,repository,issue_number,issue_title) values(9001,9001,'a/b',9001,'previous issue'),(9002,9001,$1,9002,'factory issue')`,
    [FACTORY_REPOSITORY],
  )
  await getDb()
    .insert(repository)
    .values([
      { fullName: 'a/b', enabled: true, fixes: ['owner-fix'] },
      { fullName: FACTORY_REPOSITORY, enabled: true },
    ])
})
afterAll(() => getStorageManager().dispose())
const input = {
  mode: 'auto',
  why: 'Repeated formatting errors',
  evidence: { tasks: [9001], findings: [] },
  change: { kind: 'instruction', role: 'builder', text: 'Follow the project style' },
}
it('rejects addFix before persistence and records refusal of a check removal for either proposer', async () => {
  const db = getDb()
  await expect(
    propose(db, 'a/b', 'person', { ...input, change: { kind: 'addFix', command: 'bad' } }),
  ).rejects.toThrow('addFix')
  expect(await db.select().from(overlayAdjustment)).toHaveLength(0)
  for (const who of ['person', 'specialist'] as const) {
    const row = await propose(db, 'a/b', who, {
      ...input,
      change: { kind: 'removeCheck', name: 'test' },
    })
    expect(row).toMatchObject({
      proposer: who,
      state: 'refused',
      reason: 'protectedCheck',
      change: { kind: 'removeCheck', name: 'test' },
    })
  }
})
it('keeps trial changes inactive and scopes owner undo to one repository', async () => {
  const db = getDb()
  const row = await propose(db, 'a/b', 'specialist', { ...input, mode: 'trial' })
  expect(row.state).toBe('proposed')
  expect((await loadRepoConfig(db, 'a/b')).adjustments).toBeUndefined()
  expect((await ownerAction(db, 'a/b', row.id, 'apply')).state).toBe('applied')
  await expect(ownerAction(db, FACTORY_REPOSITORY, row.id, 'undo')).rejects.toThrow(
    'unknownAdjustment',
  )
  await db.update(repository).set({ fixes: ['later'] })
  for (let i = 0; i < 2; i++)
    expect((await ownerAction(db, 'a/b', row.id, 'undo')).state).toBe('undone')
  expect(await loadRepoConfig(db, 'a/b')).toMatchObject({
    fixes: ['later'],
    adjustments: undefined,
  })
})
it('requires a measured successful check and separate owner action on the factory', async () => {
  const db = getDb()
  const enqueue = vi.fn(async (id: number) => id)
  const row = await propose(
    db,
    FACTORY_REPOSITORY,
    'specialist',
    { ...input, evidence: { tasks: [9002], findings: [] } },
    enqueue,
  )
  expect(row.state).toBe('proposed')
  const id = row.revisionId!
  expect(enqueue).toHaveBeenCalledWith(id)
  expect((await candidate(db, id)).instructions.builder).toBe(input.change.text)
  const apply = () => ownerAction(db, FACTORY_REPOSITORY, row.id, 'apply')
  await expect(apply()).rejects.toThrow('evaluationRequired')
  expect(await evaluateConfiguration(db, id, async (i, digest) => measured(db, i, digest))).toBe(
    true,
  )
  expect((await loadRepoConfig(db, FACTORY_REPOSITORY)).adjustments).toBeUndefined()
  expect((await apply()).state).toBe('applied')
})
it.each([true, false])(
  'measures only the project and restores the prior overlay on regression (%s)',
  async (worse) => {
    const db = getDb()
    const seed = async (start: number, stage: string) => {
      await getPool().query(
        `insert into task(ingress_id,repository,issue_number,issue_title,stage,created_at)
      select 1,'a/b',n,'work',$1,now()+($2::int-5)*interval '1 minute' from generate_series($2::int,$2::int+9) n`,
        [stage, start],
      )
      await recordReads(start, 10)
    }
    await getPool().query(
      "insert into ingress(delivery_id,event,payload,outcome,code,reason) values('d','issues','{}','task_created','issue_labeled','r')",
    )
    await seed(1, 'released')
    await getPool().query(
      "insert into delivery(task_id,kind,tag,url,sha,actor) select id,'release','v1','url','sha','factory' from task",
    )
    const original = await loadRepoConfig(db, 'a/b')
    const row = await propose(db, 'a/b', 'specialist', {
      ...input,
      evidence: { tasks: [1], findings: [] },
    })
    expect(row.before?.tasks).toHaveLength(10)
    await measureAdjustments(db)
    expect((await loadRepoConfig(db, 'a/b')).adjustments).toEqual([input.change])
    await seed(11, worse ? 'failed' : 'released')
    if (!worse)
      await getPool().query(
        "insert into delivery(task_id,kind,tag,url,sha,actor) select id,'release','v2','url','sha','factory' from task where id>10",
      )
    await measureAdjustments(db)
    const [result] = await db.select().from(overlayAdjustment)
    expect(result.state).toBe(worse ? 'undone' : 'kept')
    expect(result.reason).toBeTruthy()
    expect(result.after?.tasks).toHaveLength(10)
    if (worse) expect(await loadRepoConfig(db, 'a/b')).toEqual(original)
    else {
      const later = await propose(db, 'a/b', 'specialist', {
        ...input,
        change: { kind: 'costLimit', usd: 3 },
      })
      await ownerAction(db, 'a/b', row.id, 'undo')
      expect((await loadRepoConfig(db, 'a/b')).adjustments).toEqual([later.change])
    }
  },
)

it('serializes competing adjustments and never attributes foreign evidence', async () => {
  const db = getDb()
  const rows = await Promise.all([
    propose(db, 'a/b', 'person', input),
    propose(db, 'a/b', 'specialist', input),
  ])
  expect(rows.map((r) => r.state).sort()).toEqual(['applied', 'proposed'])
  await expect(
    propose(db, 'a/b', 'person', { ...input, evidence: { tasks: [99], findings: [] } }),
  ).rejects.toThrow('invalidEvidence')
  expect(await db.select().from(overlayAdjustment)).toHaveLength(2)
})

it('never accepts a measured fingerprint from an evaluation that exited unsuccessfully', async () => {
  const db = getDb()
  const row = await propose(
    db,
    FACTORY_REPOSITORY,
    'specialist',
    { ...input, evidence: { tasks: [9002], findings: [] } },
    async () => {},
  )
  expect(
    await evaluateConfiguration(db, row.revisionId!, async (id, digest) => {
      await measured(db, id, digest)
      throw new Error('failed')
    }),
  ).toBe(false)
  await expect(ownerAction(db, FACTORY_REPOSITORY, row.id, 'apply')).rejects.toThrow(
    'evaluationRequired',
  )
})

it('counts per-task outcomes once and excludes answers from the coordinator', async () => {
  const db = getDb()
  const { sample } = await import('./measure-store')
  await getPool().query(`
 insert into ingress(delivery_id,event,payload,outcome,code,reason) values('one','issues','{}','task_created','issue_labeled','r');
 insert into task(ingress_id,repository,issue_number,issue_title,stage) values(1,'a/b',1,'one','released'),(1,'a/b',2,'two','released'),(1,'another/repo',3,'other','failed');
 insert into question(task_id,body,comment_id,cost_usd,answered_at,answered_by) values(1,'question','comment',0,now(),'factory[bot]');
 insert into delivery(task_id,kind,tag,url,sha,actor) values(1,'release','v1','url','sha','factory'),(2,'release','v2','url','sha','human');
 insert into stage_event(task_id,stage,detail) values(1,'intake','{"decision":"request_changes","automatic":true}'),(1,'intake','{"decision":"request_changes"}'),(2,'intake','{"decision":"request_changes","withdrawn":true}');
 insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok) values(1,'builder','fake',1,1,100,true),(1,'builder','fake',2,2,100,true),(2,'builder','fake',1,5,100,true);
 insert into evidence(task_id,name,command,sha,exit_code,timed_out,passed,output,duration_ms) values(1,'test','test','sha',1,false,false,'',100);
 `)
  await recordReads(1, 2)
  const result = await sample(db, 'a/b', [], false)
  expect(result).toEqual({ tasks: [1, 2], sentBack: 0.5, red: 0.5, cost: 4, autonomous: 0.5 })
})

async function recordReads(start: number, count: number) {
  for (let id = start; id < start + count; id++) await loadRepoConfig(getDb(), 'a/b', id)
}

async function seedHistory(count: number, stage = 'released') {
  await getPool().query(
    "insert into ingress(delivery_id,event,payload,outcome,code,reason) values('history','issues','{}','task_created','issue_labeled','r')",
  )
  await getPool().query(
    `insert into task(ingress_id,repository,issue_number,issue_title,stage,created_at)
   select 1,'a/b',n,'work',$2,now()-interval '1 day' from generate_series(1,$1::int) n`,
    [count, stage],
  )
  if (stage === 'released')
    await getPool().query(`insert into delivery(task_id,kind,tag,url,sha,actor)
      select id,'release','v1','url','sha','human' from task where stage='released'`)
  await recordReads(1, count)
}

it('stops at the exact cumulative decimal limit and measures the same cost', async () => {
  const { costStop } = await import('./effective')
  const { sample } = await import('./measure-store')
  await seedHistory(1)
  await getPool().query(
    `insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok) values(1,'builder','fake',1,1.234564,100,true),(1,'builder','fake',2,0.015436,100,true)`,
  )
  expect.soft(await costStop(getDb(), 1, 1.25)).toContain('cost limit')
  expect((await sample(getDb(), 'a/b', [], true)).cost).toBe(1.25)
})

it('keeps a partial baseline open and refreshes it when an earlier task settles', async () => {
  const db = getDb()
  await seedHistory(10)
  await getPool().query("update task set stage='build' where id=10")
  const row = await propose(db, 'a/b', 'specialist', {
    ...input,
    evidence: { tasks: [1], findings: [] },
  })
  expect(row.before?.tasks).toHaveLength(9)
  await getPool()
    .query(`insert into task(ingress_id,repository,issue_number,issue_title,stage,created_at)
   select 1,'a/b',n,'work','failed',now()+interval '1 minute' from generate_series(11,20) n`)
  await recordReads(11, 10)
  await measureAdjustments(db)
  expect((await db.select().from(overlayAdjustment))[0].state).toBe('applied')
  await getPool().query("update task set stage='failed' where id=10")
  await measureAdjustments(db)
  const [final] = await db.select().from(overlayAdjustment)
  expect(final.before?.tasks).toHaveLength(10)
  expect(final.state).toBe('kept')
})

it('excludes pending retries from both windows until the task succeeds', async () => {
  const { sample } = await import('./measure-store')
  await seedHistory(13, 'failed')
  await getPool().query(`insert into stage_event(task_id,stage,detail) values
    (1,'failed','{"quota":true}'),(2,'failed','{"blockedBy":[4]}'),(13,'failed','{"error":"fetch failed"}')`)
  const after = () => sample(getDb(), 'a/b', [], false)
  expect.soft((await after()).tasks).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  expect
    .soft((await sample(getDb(), 'a/b', [], true)).tasks)
    .toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3])
  await getPool().query(`update task set stage='released' where id=1;
    insert into delivery(task_id,kind,tag,url,sha,actor) values(1,'release','v1','url','sha','factory')`)
  expect((await after()).autonomous).toBe(0.1)
})

it('rejects missing evidence before storing a proposal', async () => {
  await expect(
    propose(getDb(), 'a/b', 'person', { ...input, evidence: { tasks: [], findings: [] } }),
  ).rejects.toThrow(/evidence/i)
  expect(await getDb().select().from(overlayAdjustment)).toHaveLength(0)
})

it('records the full adjustment and accepts only findings belonging to the repository', async () => {
  const db = getDb()
  await getPool().query(
    "insert into finding(key,kind,subject,task_id,detail) values('mine','stalled','run',9001,'a'),('other','stalled','run',9002,'b')",
  )
  await getPool().query("update task set repository='A/B' where id=9001")
  const withFinding = (id: number) => ({ ...input, evidence: { tasks: [], findings: [id] } })
  await expect(propose(db, 'a/b', 'specialist', withFinding(2))).rejects.toThrow()
  await expect(
    propose(db, 'a/b', 'specialist', { ...input, evidence: { tasks: [9002], findings: [] } }),
  ).rejects.toThrow()
  const row = await propose(db, 'a/b', 'specialist', withFinding(1))
  await ownerAction(db, 'a/b', row.id, 'undo')
  const history = await db.select().from(overlayAdjustment)
  expect(history).toHaveLength(1)
  expect(history[0]).toMatchObject({
    ...withFinding(1),
    repositoryId: 1,
    proposer: 'specialist',
    state: 'undone',
    appliedAt: expect.any(Date),
    decidedAt: expect.any(Date),
    reason: expect.any(String),
  })
})

it('accepts project findings without a task only for the repository they identify', async () => {
  const db = getDb()
  await getPool().query(`insert into finding(key,kind,subject,ref,detail) values
    ('queue','stalled','queue','a/b','waiting'),
    ('stalled:back_merge:a/b','stalled','back_merge',null,'conflict'),
    ('foreign','stalled','queue','other/project','waiting'),
    ('stalled:back_merge:other/project','stalled','back_merge',null,'conflict')`)
  const submit = (findings: number[]) =>
    propose(db, 'a/b', 'specialist', { ...input, evidence: { tasks: [], findings } })
  for (const foreign of [3, 4])
    await expect(submit([1, foreign])).rejects.toThrow('invalidEvidence')
  expect((await submit([1, 2])).evidence.findings).toEqual([1, 2])
  expect(await db.select().from(overlayAdjustment)).toHaveLength(1)
})

it('reports stable input error codes without storing invalid requests', async () => {
  const { POST } = await import('../routes/panel/overlay')
  const call = POST.handler as unknown as (ctx: { body: unknown }) => Promise<Response>
  for (const [proposal, error] of [
    [{ ...input, evidence: { tasks: [], findings: [] } }, 'invalidEvidence'],
    [{ ...input, change: { kind: 'addFix' } }, 'addFix'],
    [{ ...input, change: { kind: 'bad' } }, 'invalidProposal'],
  ] as const) {
    const response = await call({ body: { action: 'propose', repository: 'a/b', proposal } })
    expect.soft((await response.json()).error).toEqual(error)
  }
  expect(await getDb().select().from(overlayAdjustment)).toEqual([])
})

it('counts a queued task on its first overlay read and excludes mixed retries from both windows', async () => {
  const db = getDb()
  await seedHistory(9)
  await getPool().query(
    "insert into task(ingress_id,repository,issue_number,issue_title,created_at) select 1,'a/b',n,'queued',now()-interval '1 day' from generate_series(10,12) n",
  )
  await loadRepoConfig(db, 'a/b', 11)
  const row = await propose(db, 'a/b', 'specialist', input)
  expect(row.before?.tasks).toHaveLength(9)
  for (const id of [10, 11])
    expect((await loadRepoConfig(db, 'a/b', id)).adjustments).toEqual([input.change])
  await getPool().query(`update task set stage='released' where id in (10,11,12);
    insert into delivery(task_id,kind,tag,url,sha,actor)
    select id,'release','v2','url','sha','factory' from task where id in (10,11,12);
    insert into task(ingress_id,repository,issue_number,issue_title,stage,created_at)
    select 1,'a/b',n,'next','failed',now()+interval '1 minute' from generate_series(13,22) n`)
  await recordReads(13, 10)
  await measureAdjustments(db)
  const [result] = await db.select().from(overlayAdjustment)
  expect.soft(result.before?.tasks).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1])
  expect.soft(result.after?.tasks).toEqual([10, 13, 14, 15, 16, 17, 18, 19, 20, 21])
  expect(result).toMatchObject({ state: 'applied', reason: 'waitingBaseline', decidedAt: null })
})

it('rechecks a full baseline after a retry and never substitutes a different overlay', async () => {
  const db = getDb()
  const previous = await propose(db, 'a/b', 'specialist', input)
  await seedHistory(1)
  await ownerAction(db, 'a/b', previous.id, 'undo')
  await getPool().query(`insert into task(ingress_id,repository,issue_number,issue_title,stage)
    select 1,'a/b',n,'work','released' from generate_series(2,21) n;
    insert into delivery(task_id,kind,tag,url,sha,actor)
    select id,'release','v2','url','sha','factory' from task where id between 2 and 21`)
  await recordReads(2, 10)
  const current = await propose(db, 'a/b', 'specialist', input)
  expect(current.before?.tasks).toHaveLength(10)
  await recordReads(11, 11)
  await measureAdjustments(db)
  const result = (await db.select().from(overlayAdjustment)).find((r) => r.id === current.id)!
  expect(result.before?.tasks).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2])
  expect(result.after?.tasks).toEqual([12, 13, 14, 15, 16, 17, 18, 19, 20, 21])
  expect(result.state).toBe('applied')
})

it('backfills only work passes and keeps conversation spending out of both measurement windows', async () => {
  const { sample } = await import('./measure-store')
  const { costStop } = await import('./effective')
  await seedHistory(2)
  await getPool().query(`delete from task_overlay;
    insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok,conversation,at) values
    (1,'builder','fake',1,5,100,true,true,now()-interval '1 day'),
    (2,'builder','fake',1,3,100,true,true,now()-interval '1 day'),
    (2,'builder','fake',2,2,100,true,false,now())`)
  const backfill = readFileSync('drizzle/0098_task_overlay.sql', 'utf8')
    .split('--> statement-breakpoint')
    .at(-1)!
  await getPool().query(backfill)
  expect
    .soft(
      (
        await getPool().query(
          'select task_id, first_read = (select at from agent_run where not conversation) as work from task_overlay',
        )
      ).rows,
    )
    .toEqual([{ task_id: 2, work: true }])
  for (const before of [true, false])
    expect.soft(await sample(getDb(), 'a/b', [], before)).toMatchObject({ tasks: [2], cost: 2 })
  expect(await costStop(getDb(), 2, 5)).toContain('cost limit')
})

it('waits for release claims and publication in both windows before keeping an adjustment', async () => {
  const db = getDb()
  const pool = getPool()
  await seedHistory(10, 'done')
  await pool.query("update task set stage='released' where id<=10")
  await pool.query(`insert into delivery(task_id,kind,tag,url,sha,actor)
    select id,'release','v1','url','sha','factory' from task where id < 10`)
  const row = await propose(db, 'a/b', 'specialist', input)
  expect.soft(row.before?.tasks).toHaveLength(9)
  await pool.query(`insert into task(ingress_id,repository,issue_number,issue_title,stage)
    select 1,'a/b',n,'new','released' from generate_series(11,20) n;
    insert into delivery(task_id,kind,tag,url,sha,actor)
    select id,'release','v2','url','sha','factory' from task where id between 11 and 19;
    insert into publication(task_id,repository,release_branch,promoted_sha,actor)
    values(10,'a/b','main','base','factory'),(20,'a/b','main','next','factory')`)
  const measure = async () => {
    await measureAdjustments(db)
    return (await db.select().from(overlayAdjustment))[0]
  }
  const publish = async (id: number) => {
    // shipContained writes the delivery before the publication is marked published.
    await pool.query(
      "insert into delivery(task_id,kind,tag,url,sha,actor) values($1,'release','v3','url','sha','factory')",
      [id],
    )
    expect((await measure()).state).toBe('applied')
    await pool.query("update publication set status='published' where task_id=$1", [id])
  }
  expect.soft((await measure()).before?.tasks).toHaveLength(9)
  await publish(10)
  await recordReads(11, 10)
  const pending = await measure()
  expect.soft(pending.after?.tasks).toHaveLength(9)
  expect.soft(pending.state).toBe('applied')
  await publish(20)
  expect(await measure()).toMatchObject({
    state: 'kept',
    reason: 'stable',
    after: { autonomous: 1 },
  })
})

it('keeps both original cohorts when the owner undoes a kept adjustment during measurement', async () => {
  const db = getDb()
  await seedHistory(10, 'failed')
  async function next(start: number, end: number) {
    await getPool().query(
      `insert into task(ingress_id,repository,issue_number,issue_title,stage)
      select 1,'a/b',n,'work','failed' from generate_series($1::int,$2::int) n`,
      [start, end],
    )
    await recordReads(start, end - start + 1)
  }
  const a = await propose(db, 'a/b', 'specialist', input)
  await next(11, 20)
  await measureAdjustments(db)
  const b = await propose(db, 'a/b', 'person', { ...input, change: { kind: 'costLimit', usd: 1 } })
  await next(21, 30)
  await getPool().query("update task set stage='build' where id=30")
  const measure = async () => {
    await measureAdjustments(db)
    return (await db.select().from(overlayAdjustment)).find((r) => r.id === b.id)!
  }
  const original = await measure()
  expect(original.after?.tasks).toHaveLength(9)
  await ownerAction(db, 'a/b', a.id, 'undo')
  await next(31, 40)
  const waiting = await measure()
  expect.soft(waiting.before).toEqual(b.before)
  expect.soft(waiting.after).toEqual(original.after)
  expect.soft(waiting.state).toBe('applied')
  await getPool().query("update task set stage='failed' where id=30")
  const final = await measure()
  expect(final.state).toBe('kept')
  expect(final.after?.tasks).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30])
})

it.each(['auto', 'trial'] as const)(
  'refuses a proven check that conflicts with the inherited recipe at %s application',
  async (mode) => {
    const db = getDb()
    const check = { name: 'format', command: 'pnpm format:check' }
    await db
      .update(repository)
      .set({
        checksProvenSha: 'abc',
        checksProven: [{ ...check, status: 'passed', durationMs: 10, exitCode: 0, output: '' }],
      })
    const recipe = async () => ({
      egress: [],
      checks: [{ name: 'format', command: 'npm run original' }],
    })
    const proposal = await propose(
      db,
      'a/b',
      'specialist',
      { ...input, mode, change: { kind: 'addCheck', ...check } },
      undefined,
      mode === 'auto' ? recipe : async () => undefined,
    )
    const result =
      mode === 'auto' ? proposal : await ownerAction(db, 'a/b', proposal.id, 'apply', recipe)
    expect(result).toMatchObject({ state: 'refused', reason: 'reserved' })
    expect((await loadRepoConfig(db, 'a/b')).adjustments).toBeUndefined()
    expect((await db.select().from(overlayAdjustment))[0].reason).toBe('reserved')
  },
)

it('reads the recipe outside repository locks and never falls back after a failed read', async () => {
  const db = getDb()
  const check = { name: 'lint', command: 'pnpm lint' }
  await db
    .update(repository)
    .set({
      checksProvenSha: 'abc',
      checksProven: [{ ...check, status: 'passed', durationMs: 10, exitCode: 0, output: '' }],
    })
  const change = { kind: 'addCheck', ...check }
  const read = async () => {
    await getPool().query("select id from repository where full_name='a/b' for update nowait")
    return undefined
  }
  const trial = await propose(
    db,
    'a/b',
    'specialist',
    { ...input, mode: 'trial', change },
    undefined,
    read,
  )
  await expect(
    ownerAction(db, 'a/b', trial.id, 'apply', async () => {
      throw new Error('recipe unavailable')
    }),
  ).rejects.toThrow('recipe unavailable')
  expect((await db.select().from(overlayAdjustment))[0].state).toBe('proposed')
  expect((await ownerAction(db, 'a/b', trial.id, 'apply', read)).state).toBe('applied')
})

it('preserves explicit, default and mandatory checks when an addition claims their name', async () => {
  const db = getDb()
  const names = ['test', 'changeset', 'install', 'npm-test', 'unit']
  const checksProven = names.map((name) => ({
    name,
    command: 'pnpm other',
    status: 'passed' as const,
    durationMs: 10,
    exitCode: 0,
    output: '',
  }))
  await db.update(repository).set({ checksProvenSha: 'abc', checksProven })
  const read = vi.fn(async () => undefined)
  const add = (name: string) =>
    propose(
      db,
      'a/b',
      'person',
      { ...input, change: { kind: 'addCheck', name, command: 'pnpm other' } },
      undefined,
      read,
    )
  for (const name of ['test', 'changeset', 'install'])
    expect(await add(name)).toMatchObject({ state: 'refused', reason: 'reserved' })
  read.mockClear()
  for (const [base, name] of [
    ['test', 'npm-test'],
    ['unit', 'test'],
    ['unit', 'unit'],
  ]) {
    const checks = [{ name: base, command: 'npm ci' }]
    await db.update(repository).set({ checks })
    expect(await add(name)).toMatchObject({ state: 'refused', reason: 'reserved' })
    expect((await loadRepoConfig(db, 'a/b')).checks).toEqual(checks)
  }
  expect(read).not.toHaveBeenCalled()
})

it('refuses a factory skill adjustment without changing the evaluated catalog', async () => {
  const row = await propose(getDb(), FACTORY_REPOSITORY, 'specialist', {
    ...input,
    evidence: { tasks: [9002], findings: [] },
    change: { kind: 'enableSkill', role: 'builder', id: 'factory/planner' },
  })
  expect(row).toMatchObject({ state: 'refused', reason: 'factorySkill' })
  expect((await loadRepoConfig(getDb(), FACTORY_REPOSITORY)).adjustments).toBeUndefined()
})
