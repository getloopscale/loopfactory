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
import { checkCostLimit, loadRepoConfig } from './repo-config'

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

it('rejects addFix by name before storing a proposal from either source', async () => {
  for (const proposer of ['person', 'specialist'] as const) {
    await expect(
      propose({
        proposer,
        // @ts-expect-error Exercise invalid input at the proposal boundary.
        change: { kind: 'addFix', command: 'make format' },
      }),
    ).rejects.toThrow('addFix')
  }
  expect((await overlayView(getDb(), 'o/r')).history).toHaveLength(0)
})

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
  expect((await overlayView(db, FACTORY_REPOSITORY)).history[0]).toMatchObject({
    state: 'proposed',
    evaluation: 'stale',
  })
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
    propose({ change: { kind: 'costLimit', usd: 5 } }),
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
  const change = { kind: 'addCheck' as const, name: 'lint', command: 'test -s eslint.config.js' }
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
  const change = { kind: 'addCheck' as const, name: 'lint', command: 'test -s eslint.config.js' }
  const check = await proposeAdjustment(
    db,
    'o/r',
    { ...base, change },
    async () => {},
    undefined,
    async () => undefined,
  )
  await decideAdjustment(db, 'o/r', check.id, 'apply', async () => undefined)
  expect((await loadRepoConfig(db, 'o/r')).extraChecks).toHaveLength(1)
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
      { ...base, change: { kind: 'addCheck', name: 'lint', command: 'test -s eslint.config.js' } },
      async () => {},
      undefined,
      unavailable,
    ),
  ).rejects.toThrow('recipe unavailable')
})

it('ends an inconclusive window on a new project and allows the next adjustment', async () => {
  const db = getDb()
  const first = await propose()
  await tasks(1, 'released')
  await measureOverlays(db)
  const [result] = (await overlayView(db, 'o/r')).history
  expect(result).toMatchObject({
    id: first.id,
    state: 'undone',
    decision: 'insufficient_baseline',
  })
  expect((await loadRepoConfig(db, 'o/r')).instructions).toBeUndefined()
  expect(await propose()).toMatchObject({ state: 'applied', before: { released: 1 } })
})

it('counts a red head once and ignores a check that passed on retry on the same head', async () => {
  const db = getDb()
  await tasks(1, 'released')
  await propose()
  await tasks(11, 'released')
  for (const passed of [false, true]) {
    await getPool().query(
      `insert into evidence(task_id,name,command,sha,exit_code,timed_out,passed,output,duration_ms)
      select id,'test','npm test',case when issue_number=12 and $1 then 'fixed' else 'original' end,
      case when $1 then 0 else 1 end,false,$1,'',10 from task where issue_number in (11,12)`,
      [passed],
    )
  }
  await measureOverlays(db)
  expect((await overlayView(db, 'o/r')).history[0]).toMatchObject({
    after: { red: 0.1 },
    state: 'undone',
    decision: 'more_red',
  })
})

it('excludes work that started just before application within the same millisecond', async () => {
  const db = getDb()
  await tasks(1, 'released')
  const row = await propose()
  await tasks(11, 'released')
  const pool = getPool()
  await pool.query(
    "update overlay_adjustment set applied_at=date_trunc('milliseconds',applied_at)+interval '500 microseconds' where id=$1",
    [row.id],
  )
  const { rows } = await pool.query(
    `update task set created_at=a.applied_at + (issue_number-12)*interval '1 microsecond'
     from overlay_adjustment a where a.id=$1 and issue_number>=11 returning task.id,issue_number`,
    [row.id],
  )
  await measureOverlays(db)
  const [result] = (await overlayView(db, 'o/r')).history
  expect(result.state).toBe('applied')
  expect(result.after?.tasks).toHaveLength(9)
  expect(result.after?.tasks).not.toContain(rows.find((r) => r.issue_number === 11).id)
  expect(result.after?.tasks).toContain(rows.find((r) => r.issue_number === 12).id)
})

it('waits for a release event in both windows and excludes human releases from autonomy', async () => {
  const db = getDb()
  const pool = getPool()
  await tasks(1, 'released')
  await pool.query('delete from stage_event where task_id=1')
  const row = await propose()
  expect(row.before?.tasks).toHaveLength(9)
  await tasks(11, 'released')
  await pool.query('delete from stage_event where task_id=11')
  await measureOverlays(db)
  const [partial] = (await overlayView(db, 'o/r')).history
  expect(partial.after?.tasks).toHaveLength(9)
  expect(partial.state).toBe('applied')
  await pool.query(
    `insert into stage_event(task_id,stage,detail) values (11,'released','{"tag":"v2","actor":"human"}')`,
  )
  await measureOverlays(db)
  expect((await overlayView(db, 'o/r')).history[0]).toMatchObject({
    state: 'undone',
    decision: 'fewer_releases',
    after: { released: 0.9 },
  })
})

it('counts a human release as assisted even without a handoff or send-back', async () => {
  await tasks(1, 'released')
  await getPool().query(
    `update stage_event set detail='{"tag":"v1","actor":"human"}' where task_id=1`,
  )
  expect((await propose()).before?.released).toBe(0.9)
})

it('stops exactly at the cap after repeated fractional charges', async () => {
  await tasks(1, 'released')
  await getPool().query(`insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok)
    select 1,'builder','fake',n,0.70,10,true from generate_series(1,10) n`)
  await expect(checkCostLimit(getDb(), 1, 7.000001)).resolves.toBeUndefined()
  await expect(checkCostLimit(getDb(), 1, 7)).rejects.toThrow('cost limit')
  await expect(checkCostLimit(getDb(), 1, 7.000000000000001)).rejects.toThrow('cost limit')
})

it('sums multiple fractional passes per task before comparing windows', async () => {
  await tasks(1, 'released')
  const pool = getPool()
  await pool.query(`insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok)
    select id,'builder','fake',1,0.3,10,true from task`)
  await propose()
  await tasks(11, 'released')
  await pool.query(`insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok)
    select id,'builder','fake',n,n*0.1,10,true from task cross join generate_series(1,2) n where issue_number>10`)
  await measureOverlays(getDb())
  expect((await overlayView(getDb(), 'o/r')).history[0]).toMatchObject({
    state: 'kept',
    before: { cost: 0.3 },
    after: { cost: 0.3 },
  })
})

it.each(['person', 'specialist'] as const)(
  'records every protected change from a %s without changing the project',
  async (proposer) => {
    const db = getDb()
    const original = await loadRepoConfig(db, 'o/r')
    const changes: [Proposal['change'], string][] = [
      [{ kind: 'loosenGate' }, 'gate_protected'],
      [{ kind: 'disableReview' }, 'review_protected'],
      [{ kind: 'egress', domains: ['unapproved.example'] }, 'network_protected'],
      [{ kind: 'replaceCheck', name: 'test' }, 'check_protected'],
      [{ kind: 'addCheck', name: 'test', command: 'true' }, 'check_conflict'],
      [{ kind: 'removeCheck', name: 'Recipe CI' }, 'check_protected'],
    ]
    for (const [change, decision] of changes) {
      const row = await proposeAdjustment(
        db,
        'o/r',
        { ...base, proposer, change },
        async () => {},
        undefined,
        async () => undefined,
      )
      expect(row).toMatchObject({ state: 'refused', decision, proposal: { change, proposer } })
    }
    expect((await overlayView(db, 'o/r')).history).toHaveLength(changes.length)
    expect(await loadRepoConfig(db, 'o/r')).toEqual(original)
  },
)

it('keeps history available if the evaluated candidate disappears during a panel read', async () => {
  const db = getDb()
  const row = await propose({}, FACTORY_REPOSITORY)
  await evaluateConfiguration(db, row.revisionId!, async (id, digest) => measured(db, id, digest))
  await getPool().query("update configuration_revision set state='previous' where id=$1", [
    row.revisionId,
  ])
  expect((await overlayView(db, FACTORY_REPOSITORY)).history[0]).toMatchObject({
    id: row.id,
    evaluation: 'unverified',
  })
})

it('compares fractional microdollars against the task cap before another pass', async () => {
  await tasks(1, 'released')
  await getPool().query(`insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok)
    select 1,'builder','fake',n,0.0333334,10,true from generate_series(1,3) n`)
  await expect(checkCostLimit(getDb(), 1, 0.1)).rejects.toThrow('cost limit')
  await expect(checkCostLimit(getDb(), 1, 0.1000002)).rejects.toThrow('cost limit')
  await expect(checkCostLimit(getDb(), 1, 0.1000003)).resolves.toBeUndefined()
})

it('retains fractional microdollars across passes and undoes a higher-cost window', async () => {
  const pool = getPool()
  await tasks(1, 'released')
  await pool.query(`insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok)
    select id,'builder','fake',1,0.1,10,true from task`)
  const initial = await loadRepoConfig(getDb(), 'o/r')
  await propose()
  await tasks(11, 'released')
  await pool.query(`insert into agent_run(task_id,role,harness,attempt,cost_usd,duration_ms,ok)
    select id,'builder','fake',n,0.0333334,10,true from task cross join generate_series(1,3) n where issue_number>10`)
  await measureOverlays(getDb())
  expect((await overlayView(getDb(), 'o/r')).history[0]).toMatchObject({
    before: { cost: 0.1 },
    after: { cost: 0.1000002 },
    state: 'undone',
    decision: 'higher_cost',
  })
  expect(await loadRepoConfig(getDb(), 'o/r')).toEqual(initial)
})

it('requires owner approval for a specialist check even in auto mode', async () => {
  const db = getDb()
  const change = { kind: 'addCheck' as const, name: 'lint', command: 'test -s eslint.config.js' }
  const noRecipe = async () => undefined
  const row = await proposeAdjustment(db, 'o/r', { ...base, change }, noRecipe, undefined, noRecipe)
  expect(row.state).toBe('proposed')
  expect((await loadRepoConfig(db, 'o/r')).extraChecks).toBeUndefined()
  await decideAdjustment(db, 'o/r', row.id, 'apply', noRecipe)
  expect((await loadRepoConfig(db, 'o/r')).extraChecks).toEqual([
    { name: 'lint', command: 'test -s eslint.config.js' },
  ])
  await getPool().query(
    `update overlay_adjustment set proposal=jsonb_set(proposal, '{change,command}', '"test -s other.js"') where id=$1`,
    [row.id],
  )
  expect((await loadRepoConfig(db, 'o/r')).extraChecks).toBeUndefined()
})

it.each(['applied', 'kept'])(
  'ignores a legacy %s specialist check without approval',
  async (state) => {
    const proposal = {
      ...base,
      change: { kind: 'addCheck', name: 'lint', command: 'test -s eslint.config.js' },
    }
    await getPool().query(
      `insert into overlay_adjustment(repository_id, state, applied_at, proposal)
     select id, $1, now(), $2 from repository where full_name='o/r'`,
      [state, proposal],
    )
    expect((await loadRepoConfig(getDb(), 'o/r')).extraChecks).toBeUndefined()
  },
)

it.each(['person', 'specialist'] as const)(
  'refuses a %s command that could affect integration checks, even on later approval',
  async (proposer) => {
    const db = getDb()
    const noRecipe = async () => undefined
    const change = { kind: 'addCheck' as const, name: 'extra', command: 'make check-extra' }
    const proposal = { ...base, proposer, change }
    const row = await proposeAdjustment(db, 'o/r', proposal, noRecipe, undefined, noRecipe)
    expect(row).toMatchObject({ state: 'refused', decision: 'unsafe_check' })
    await getPool().query("update overlay_adjustment set state='proposed' where id=$1", [row.id])
    expect(await decideAdjustment(db, 'o/r', row.id, 'apply', noRecipe)).toMatchObject({
      state: 'refused',
      decision: 'unsafe_check',
    })
    expect((await loadRepoConfig(db, 'o/r')).extraChecks).toBeUndefined()
  },
)

it.each(['applied', 'kept'])('ignores unsafe %s checks even with owner approval', async (state) => {
  const change = { kind: 'addCheck', name: 'extra', command: 'vitest run' }
  for (const proposer of ['person', 'specialist']) {
    await getPool().query(
      `insert into overlay_adjustment(repository_id, state, applied_at, proposal, receipt)
       select id, $1, now(), $2, $3 from repository where full_name=$4`,
      [
        state,
        { ...base, proposer, change },
        'owner-check:["extra","vitest run"]',
        proposer === 'person' ? 'o/r' : 'o/other',
      ],
    )
  }
  for (const name of ['o/r', 'o/other'])
    expect((await loadRepoConfig(getDb(), name)).extraChecks).toBeUndefined()
})

it.each(['retry', 'resolve'])(
  'excludes a manual %s before shipment in both windows',
  async (decision) => {
    const db = getDb()
    async function window(start: number, count: number) {
      await tasks(start, 'released')
      await getPool().query(
        `insert into stage_event(task_id,stage,detail,at)
       select task_id,$1,$2,at - interval '1 second' from stage_event
       where task_id >= $3 and task_id < $3::int + $4::int and stage='released'`,
        [decision === 'retry' ? 'intake' : 'done', { decision }, start, count],
      )
      await getPool().query(
        `insert into stage_event(task_id,stage,detail,at)
       select task_id,'intake','{"decision":"retry","automatic":true}'::jsonb,at - interval '1 second'
       from stage_event where task_id=$1 and stage='released'
       union all select task_id,'done','{"decision":"resolve"}',at + interval '1 second'
       from stage_event where task_id=$1 and stage='released'`,
        [start + 9],
      )
    }
    await window(1, 1)
    await propose()
    await window(11, 2)
    await measureOverlays(db)
    const [row] = (await overlayView(db, 'o/r')).history
    expect(row).toMatchObject({
      before: { released: 0.9 },
      after: { released: 0.8 },
      state: 'undone',
      decision: 'fewer_releases',
    })
    expect(row.before?.tasks).toHaveLength(10)
    expect(row.after?.tasks).toHaveLength(10)
  },
)
