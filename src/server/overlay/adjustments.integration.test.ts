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
  evidence: { tasks: [], findings: [] },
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
      reason: expect.stringContaining('test'),
    })
  }
})
it('keeps trial changes inactive and scopes owner undo to one repository', async () => {
  const db = getDb()
  const row = await propose(db, 'a/b', 'specialist', { ...input, mode: 'trial' })
  expect(row.state).toBe('proposed')
  expect((await loadRepoConfig(db, 'a/b')).adjustments).toBeUndefined()
  expect((await ownerAction(db, 'a/b', row.id, 'apply')).state).toBe('applied')
  await expect(ownerAction(db, FACTORY_REPOSITORY, row.id, 'undo')).rejects.toThrow('Unknown')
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
  const row = await propose(db, FACTORY_REPOSITORY, 'specialist', input, enqueue)
  expect(row.state).toBe('proposed')
  const id = row.revisionId!
  expect(enqueue).toHaveBeenCalledWith(id)
  expect((await candidate(db, id)).instructions.builder).toBe(input.change.text)
  const apply = () => ownerAction(db, FACTORY_REPOSITORY, row.id, 'apply')
  await expect(apply()).rejects.toThrow('evals:check')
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
  ).rejects.toThrow('Evidence')
  expect(await db.select().from(overlayAdjustment)).toHaveLength(2)
})

it('never accepts a measured fingerprint from an evaluation that exited unsuccessfully', async () => {
  const db = getDb()
  const row = await propose(db, FACTORY_REPOSITORY, 'specialist', input, async () => {})
  expect(
    await evaluateConfiguration(db, row.revisionId!, async (id, digest) => {
      await measured(db, id, digest)
      throw new Error('failed')
    }),
  ).toBe(false)
  await expect(ownerAction(db, FACTORY_REPOSITORY, row.id, 'apply')).rejects.toThrow('evals:check')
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
  const result = await sample(db, 'a/b', new Date(0), false)
  expect(result).toEqual({ tasks: [1, 2], sentBack: 0.5, red: 0.5, cost: 4, autonomous: 0.5 })
})
