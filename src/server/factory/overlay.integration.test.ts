import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import type { Proposal } from '../../shared/repository-overlay'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { FACTORY_REPOSITORY } from '../evals/cases'
import {
  candidate,
  evaluateConfiguration,
  measured,
  finishCheck,
} from '../evals/configuration-check'
import { measureOverlays } from '../metrics/overlay-measure'
import { overlayView as readOverlay } from '../panel/repository-overlay'
import { proposeAdjustment, decideAdjustment } from './overlay-store'
import { loadRepoConfig } from './repo-config'

const overlayView = (
  db: ReturnType<typeof getDb>,
  name: string,
  read: Parameters<typeof readOverlay>[2] = async () => undefined,
) => readOverlay(db, name, read)
beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate setting, agent_setting_change, repository, ingress restart identity cascade',
  )
  await getPool().query("insert into repository(full_name) values ('o/r'),('o/other'),($1)", [
    FACTORY_REPOSITORY,
  ])
})
afterAll(() => getStorageManager().dispose())
const base: Proposal = {
  proposer: 'specialist',
  specialist: 'builder',
  mode: 'auto',
  reason: 'repeated omissions',
  evidence: { tasks: [1], findings: [] },
  change: { kind: 'instruction', role: 'builder', text: 'Check the manifest.' },
}
const propose = (patch: Partial<Proposal> = {}, name = 'o/r') =>
  proposeAdjustment(getDb(), name, { ...base, ...patch }, async (id) => id)

it('records a refusal for removing a check for either proposer', async () => {
  for (const proposer of ['person', 'specialist'] as const) {
    expect(
      await propose({ proposer, change: { kind: 'removeCheck', name: 'test' } }),
    ).toMatchObject({ state: 'refused', decision: 'check_protected' })
  }
  expect((await overlayView(getDb(), 'o/r')).history).toHaveLength(2)
})
it('isolates trial proposals, serializes application and undoes once', async () => {
  const db = getDb()
  const trial = await propose({ mode: 'trial' })
  expect((await loadRepoConfig(db, 'o/r')).instructions).toBeUndefined()
  await expect(decideAdjustment(db, 'o/other', trial.id, 'apply')).rejects.toThrow('Unknown')
  await decideAdjustment(db, 'o/r', trial.id, 'apply')
  expect((await loadRepoConfig(db, 'O/R')).instructions?.builder).toBe('Check the manifest.')
  expect((await loadRepoConfig(db, 'o/other')).instructions).toBeUndefined()
  expect((await propose()).state).toBe('proposed')
  for (let i = 0; i < 2; i++)
    expect((await decideAdjustment(db, 'o/r', trial.id, 'undo')).state).toBe('undone')
  expect((await loadRepoConfig(db, 'o/r')).instructions).toBeUndefined()
})
it('requires both a successful evaluation and explicit owner application', async () => {
  const db = getDb()
  const row = await propose({}, FACTORY_REPOSITORY)
  expect(row.state).toBe('proposed')
  const apply = () => decideAdjustment(db, FACTORY_REPOSITORY, row.id, 'apply')
  await expect(apply()).rejects.toThrow('evals:check')
  expect((await candidate(db, row.revisionId!)).instructions.builder).toBe('Check the manifest.')
  expect(
    await evaluateConfiguration(db, row.revisionId!, async (id, digest) =>
      measured(db, id, digest),
    ),
  ).toBe(true)
  expect(await finishCheck(db, row.revisionId!, false)).toBe(false)
  expect((await overlayView(db, FACTORY_REPOSITORY)).history[0]).toMatchObject({
    state: 'proposed',
    evaluation: 'passed',
  })
  expect((await loadRepoConfig(db, FACTORY_REPOSITORY)).instructions).toBeUndefined()
  expect((await apply()).state).toBe('applied')
  expect((await loadRepoConfig(db, FACTORY_REPOSITORY)).instructions?.builder).toBe(
    'Check the manifest.',
  )
})
it('refuses a factory proposal when the check exits without measured evidence', async () => {
  const row = await propose({}, FACTORY_REPOSITORY)
  expect(await evaluateConfiguration(getDb(), row.revisionId!, async () => {})).toBe(false)
  expect((await overlayView(getDb(), FACTORY_REPOSITORY)).history[0]).toMatchObject({
    state: 'refused',
    evaluation: 'failed',
  })
  await expect(decideAdjustment(getDb(), FACTORY_REPOSITORY, row.id, 'apply')).rejects.toThrow(
    'no longer proposed',
  )
})
it('rejects an evaluation for stale settings', async () => {
  const db = getDb()
  const row = await propose({}, FACTORY_REPOSITORY)
  await evaluateConfiguration(db, row.revisionId!, async (id, digest) => measured(db, id, digest))
  await getPool().query("insert into setting(key,value) values('agent.builder','claude-code')")
  await getPool().query('update repository set run_limit_minutes=42')
  await expect(decideAdjustment(db, FACTORY_REPOSITORY, row.id, 'apply')).rejects.toThrow(
    'evals:check',
  )
})
async function tasks(start: number, stage: string) {
  await getPool().query(
    `with i as (insert into ingress(delivery_id,event,payload,outcome,code,reason) values ($1,'issues','{}','task_created','issue_labeled','r') returning id),
  t as (insert into task(ingress_id,repository,issue_number,issue_title,stage,created_at)
  select i.id,'o/r',n,'test',$2,clock_timestamp() from i,generate_series($3::int,$3::int+9) n returning id)
  insert into stage_event(task_id,stage,detail) select id,$2,'{"tag":"v1"}' from t`,
    ['d' + start, stage, start],
  )
}
it.each(['failed', 'released'])('settles a window of %s tasks exactly once', async (stage) => {
  const db = getDb()
  await tasks(1, 'released')
  const initial = await loadRepoConfig(db, 'o/r')
  const row = await propose()
  await tasks(11, stage)
  await measureOverlays(db)
  await measureOverlays(db)
  const [result] = (await overlayView(db, 'o/r')).history
  expect(result.before?.released).toBe(1)
  expect(result.after?.tasks).toHaveLength(10)
  if (stage === 'failed') {
    expect(result.state).toBe('undone')
    expect(result.decision).toContain('fewer_releases')
    expect(await loadRepoConfig(db, 'o/r')).toEqual(initial)
  } else {
    expect(result.state).toBe('kept')
    await propose({ change: { kind: 'costLimit', usd: 5 } })
    await decideAdjustment(db, 'o/r', row.id, 'undo')
    expect(await loadRepoConfig(db, 'o/r')).toEqual({ ...initial, costLimitUsd: 5 })
  }
})

it('serializes simultaneous auto proposals on the same repository', async () => {
  const [first, second] = await Promise.all([
    propose(),
    propose({ change: { kind: 'addFix', command: 'make format' } }),
  ])
  expect([first.state, second.state].sort()).toEqual(['applied', 'proposed'])
})

it('measures send-backs, failed checks and cumulative pass cost only for this project', async () => {
  await tasks(1, 'released')
  const pool = getPool()
  await pool.query(`insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok)
  select id,'builder','fake',1,2,10,true from task`)
  await propose()
  await tasks(11, 'released')
  await pool.query(`update task set repository='o/other' where issue_number=20`)
  await pool.query(
    `insert into stage_event(task_id,stage,detail) select id,'intake','{"decision":"request_changes","automatic":true}' from task where issue_number=11`,
  )
  await pool.query(`insert into evidence(task_id,name,command,sha,exit_code,timed_out,passed,output,duration_ms)
  select id,'test','test','abc',1,false,false,'failed',10 from task where issue_number=12`)
  await pool.query(`insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok)
  select id,'builder','fake',n,1.5,10,true from task cross join generate_series(1,2) n where issue_number>=11`)
  await measureOverlays(getDb())
  const [row] = (await overlayView(getDb(), 'o/r')).history
  expect(row.state).toBe('applied')
  expect(row.before?.cost).toBe(2)
  expect(row.after).toMatchObject({ sentBack: 1 / 9, red: 1 / 9, cost: 3 })
})

it('rejects empty evidence before recording a proposal from either source', async () => {
  for (const proposer of ['person', 'specialist'] as const)
    await expect(propose({ proposer, evidence: { tasks: [], findings: [] } })).rejects.toThrow()
  expect((await overlayView(getDb(), 'o/r')).history).toHaveLength(0)
})

it('refuses recipe collisions at proposal and rechecks the recipe before approval', async () => {
  const db = getDb()
  const recipe = async () => ({ checks: [{ name: 'lint', command: 'strict lint' }], egress: [] })
  const change = { kind: 'addCheck' as const, name: 'lint', command: 'true' }
  const add = (mode: Proposal['mode']) =>
    proposeAdjustment(
      db,
      'o/r',
      { ...base, mode, change },
      async () => {},
      undefined,
      mode === 'auto' ? recipe : async () => undefined,
    )
  expect(await add('auto')).toMatchObject({ state: 'refused', decision: 'check_conflict' })
  const trial = await add('trial')
  expect(await decideAdjustment(db, 'o/r', trial.id, 'apply', recipe)).toMatchObject({
    state: 'refused',
    decision: 'check_conflict',
  })
  expect((await overlayView(db, 'o/r', recipe)).checks).toEqual((await recipe()).checks)
})

it('shows only the winning baseline check after a later recipe or settings collision', async () => {
  const db = getDb()
  const change = { kind: 'addCheck' as const, name: 'lint', command: 'extra lint' }
  await proposeAdjustment(
    db,
    'o/r',
    { ...base, change },
    async () => {},
    undefined,
    async () => undefined,
  )
  const recipe = async () => ({ checks: [{ name: 'lint', command: 'strict lint' }], egress: [] })
  expect((await overlayView(db, 'o/r', recipe)).checks).toEqual((await recipe()).checks)
  await getPool().query("update repository set checks=$1 where full_name='o/r'", [
    JSON.stringify([{ name: 'lint', command: 'owner lint' }]),
  ])
  expect((await overlayView(db, 'o/r', recipe)).checks).toEqual([
    { name: 'lint', command: 'owner lint' },
  ])
})

it('excludes pending publications and scheduled retries from both windows until settled', async () => {
  const db = getDb()
  const pool = getPool()
  async function pending(n: number) {
    await pool.query(
      "insert into publication(task_id,repository,release_branch,promoted_sha,actor) select id,repository,'main','abc','owner' from task where issue_number=$1",
      [n],
    )
    await pool.query(
      'update stage_event set detail=\'{"publishing":true}\' where task_id=(select id from task where issue_number=$1)',
      [n],
    )
    await pool.query("update task set stage='failed' where issue_number=$1", [n + 1])
    await pool.query(
      "update stage_event set stage='failed',detail='{\"quota\":true}' where task_id=(select id from task where issue_number=$1)",
      [n + 1],
    )
  }
  await tasks(1, 'released')
  await pending(9)
  const row = await propose()
  await tasks(11, 'released')
  await pending(11)
  await measureOverlays(db)
  const [partial] = (await overlayView(db, 'o/r')).history
  expect(partial.before?.tasks).toHaveLength(8)
  expect(partial.after?.tasks).toHaveLength(8)
  expect(partial.state).toBe('applied')
  await pool.query("update publication set status='published'")
  await pool.query("update task set stage='released' where issue_number in (10,12)")
  await pool.query(
    `insert into stage_event(task_id,stage,detail) select id,'released','{"tag":"v2"}' from task where issue_number between 9 and 12`,
  )
  await measureOverlays(db)
  const [settled] = (await overlayView(db, 'o/r')).history
  expect(settled).toMatchObject({ id: row.id, state: 'kept', after: { released: 1 } })
  expect(settled.after?.tasks).toHaveLength(10)
})

it('fills the window past a scheduled retry and a waiting tag even when its release event has a tag', async () => {
  const pool = getPool()
  await tasks(1, 'released')
  await tasks(11, 'released')
  await pool.query(
    "insert into publication(task_id,repository,release_branch,promoted_sha,actor,kind) select id,repository,'main','abc','owner','tag' from task where issue_number=20",
  )
  await pool.query("update task set stage='failed' where issue_number=19")
  await pool.query(
    `update stage_event set stage='failed',detail='{"error":"fetch failed"}' where task_id=(select id from task where issue_number=19)`,
  )
  const row = await propose()
  expect(row.before?.tasks).toEqual([18, 17, 16, 15, 14, 13, 12, 11, 10, 9])
})

it('still offers undo history when the current recipe cannot be read, without guessing the checks', async () => {
  const row = await propose()
  const unavailable = async () => {
    throw new Error('recipe unavailable')
  }
  const view = await overlayView(getDb(), 'o/r', unavailable)
  expect(view).toMatchObject({
    checks: [],
    checksUnavailable: true,
    history: [{ id: row.id, state: 'applied' }],
  })
  await expect(
    proposeAdjustment(
      getDb(),
      'o/r',
      { ...base, change: { kind: 'addCheck', name: 'lint', command: 'true' } },
      async () => {},
      undefined,
      unavailable,
    ),
  ).rejects.toThrow('recipe unavailable')
})
