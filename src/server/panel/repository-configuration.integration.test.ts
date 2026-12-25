import { changeOverlay, overlayAction } from './overlay'
import { measureOverlays, ownerDecision, proposeAdjustment } from '../factory/overlay-store'
import { jobBackend } from '../factory/job-backend'
import { SKILLS } from '../factory/agent-plugin'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterEach, afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { FACTORY_REPOSITORY } from '../evals/cases'
import {
  candidate,
  evaluateConfiguration,
  finishCheck,
  measured,
} from '../evals/configuration-check'
import { activeConfiguration } from '../factory/role-instructions'
import { configurationView, saveConfiguration } from './repository-configuration'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate setting, agent_setting_change, repository restart identity cascade',
  )
  await getPool().query("insert into repository(full_name) values ('o/r'),($1)", [
    FACTORY_REPOSITORY,
  ])
})
afterAll(() => getStorageManager().dispose())
afterEach(() => {
  vi.unstubAllEnvs()
})
const enqueue = vi.fn(async (id: number) => id)
const save = (expected: number, text: string, repository = FACTORY_REPOSITORY) =>
  saveConfiguration(
    getDb(),
    { repository, section: 'instructions', expected, value: { builder: text } },
    enqueue,
  )
it('keeps a history, rejects stale and foreign restores, and restores defaults', async () => {
  const db = getDb()
  const a = await save(0, 'first', 'o/r')
  const b = await save(a.id, 'second', 'o/r')
  expect(await activeConfiguration(db, 'O/R', 'instructions')).toEqual({ builder: 'second' })
  await expect(save(a.id, 'stale', 'o/r')).rejects.toThrow(/changed/)
  await expect(
    saveConfiguration(
      db,
      { repository: FACTORY_REPOSITORY, section: 'instructions', expected: 0, restore: a.id },
      enqueue,
    ),
  ).rejects.toThrow(/Unknown revision/)
  const restore = (expected: number, id: number) =>
    saveConfiguration(
      db,
      { repository: 'o/r', section: 'instructions', expected, restore: id },
      enqueue,
    )
  const c = await restore(b.id, a.id)
  expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({ builder: 'first' })
  await restore(c.id, 0)
  expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({})
  expect((await configurationView(db, 'instructions', 'o/r')).history.map((r) => r.state)).toEqual([
    'active',
    'previous',
    'previous',
    'previous',
  ])
})
it('requires both a measured pass and successful exit for the current proposal, including restores', async () => {
  const db = getDb()
  const active = () => activeConfiguration(db, FACTORY_REPOSITORY, 'instructions')
  const a = await save(0, 'first')
  expect(enqueue).toHaveBeenCalledWith(a.id)
  expect(await active()).toEqual({})
  const { digest } = await candidate(db, a.id)
  expect(
    await evaluateConfiguration(db, a.id, async (id, hash) => {
      expect(hash).toBe(digest)
      await measured(db, id, hash)
    }),
  ).toBe(true)
  const b = await save(a.id, 'unmeasured')
  expect(await evaluateConfiguration(db, b.id, async () => {})).toBe(false)
  const c = await save(b.id, 'failed')
  expect(
    await evaluateConfiguration(db, c.id, async (id) => {
      await measured(db, id, 'pass')
      throw Error('failed')
    }),
  ).toBe(false)
  const d = await save(c.id, 'stale')
  await measured(db, d.id, 'pass')
  const e = await saveConfiguration(
    db,
    { repository: FACTORY_REPOSITORY, section: 'instructions', restore: 0, expected: d.id },
    enqueue,
  )
  expect(e.state).toBe('pending')
  expect(await finishCheck(db, d.id, 'pass')).toBe(false)
  expect(await active()).toEqual({ builder: 'first' })
  expect(
    (await configurationView(db, 'instructions', FACTORY_REPOSITORY)).history.map((r) => r.state),
  ).toEqual(['pending', 'superseded', 'failed', 'failed', 'active'])
})
it('rolls back the revision if enqueue fails for a configured fork', async () => {
  await expect(
    saveConfiguration(
      getDb(),
      { repository: 'o/r', section: 'instructions', expected: 0, value: {} },
      async () => {
        throw Error('queue down')
      },
      'o/r',
    ),
  ).rejects.toThrow('queue down')
  expect((await configurationView(getDb(), 'instructions', 'o/r')).history).toEqual([])
})

it('restores the whole trigger section independently of gated instructions', async () => {
  const db = getDb()
  const enqueue = vi.fn(async () => {})
  const base = { section: 'triggers' as const, repository: FACTORY_REPOSITORY }
  const value = { answer: { enabled: false }, issue_labeled: { enabled: true, label: 'ready' } }
  const first = await saveConfiguration(db, { ...base, value, expected: 0 }, enqueue)
  const second = await saveConfiguration(db, { ...base, expected: first.id, restore: 0 }, enqueue)
  await saveConfiguration(db, { ...base, expected: second.id, restore: first.id }, enqueue)
  expect(await activeConfiguration(db, FACTORY_REPOSITORY, 'triggers')).toEqual(value)
  expect(await activeConfiguration(db, 'o/r', 'triggers')).toEqual({})
  expect(enqueue).not.toHaveBeenCalled()
})

it.each(['agent.builder', 'agent.builder.model', 'agent.reviewer.effort'])(
  'rejects drift in %s between measurement and activation',
  async (key) => {
    const db = getDb()
    const { id } = await save(0, 'candidate')
    const passed = await evaluateConfiguration(db, id, async (_, digest) => {
      await measured(db, id, digest)
      await getPool().query('insert into setting(key,value) values ($1,$2)', [
        key,
        key === 'agent.builder' ? 'codex' : 'codex:changed',
      ])
    })
    expect(passed).toBe(false)
    expect(await activeConfiguration(db, FACTORY_REPOSITORY, 'instructions')).toEqual({})
    expect((await configurationView(db, 'instructions', FACTORY_REPOSITORY)).history[0].state).toBe(
      'failed',
    )
  },
)
it('rejects a receipt from another configuration even after successful exit', async () => {
  const { id } = await save(0, 'candidate')
  expect(
    await evaluateConfiguration(getDb(), id, async () => measured(getDb(), id, 'unrelated')),
  ).toBe(false)
})
it('pins the case environment and repository choices and rejects a changed repository', async () => {
  const { id } = await save(0, 'candidate')
  const before = await candidate(getDb(), id)
  await measured(getDb(), id, before.digest)
  await getPool().query("update repository set harness='codex' where full_name=$1", [
    FACTORY_REPOSITORY,
  ])
  expect(await finishCheck(getDb(), id, before.digest)).toBe(false)
})
it('recovers an expired evaluation lease without accepting evidence from the interrupted attempt', async () => {
  const job = (await import('../jobs/evaluate-configuration')).default
  const backend = jobBackend()
  await backend.migrate()
  await getPool().query('truncate loopzero_jobs')
  const { id } = await save(0, 'interrupted')
  const input = { id }
  await backend.enqueue({ name: 'evaluate-configuration', input, maxAttempts: job.maxAttempts })
  expect(await backend.dequeue({})).toMatchObject([{ attempts: 1 }])
  const before = await candidate(getDb(), id)
  await measured(getDb(), id, before.digest)
  await getPool().query("update loopzero_jobs set locked_until=now()-interval '1 second'")
  const [delivery] = await backend.dequeue({})
  expect(delivery?.attempts).toBe(2)
  await job.handler({
    input,
    inputs: [input],
    traceId: 'recovery',
    attempt: delivery.attempts,
    signal: new AbortController().signal,
    extendLease: async () => {},
    queue: undefined as never,
  })
  expect(
    (await configurationView(getDb(), 'instructions', FACTORY_REPOSITORY)).history[0].state,
  ).toBe('failed')
  expect(await finishCheck(getDb(), id, before.digest)).toBe(false)
})
it('shows exactly the skills used by each logical role', async () => {
  const view = await configurationView(getDb(), 'instructions', 'o/r')
  expect(view.skills).toEqual({ ...SKILLS, lens: SKILLS.reviewer })
})

it('keeps the original engine and fixture choices for every case even when live choices change', async () => {
  const db = getDb()
  const { id } = await save(0, 'instructions')
  await getPool().query("insert into setting(key,value) values('agent.builder','claude-code')")
  const snapshot = await candidate(db, id)
  await getPool().query("update setting set value='codex' where key='agent.builder'")
  expect(snapshot.inputs.env.FACTORY_HARNESS).toBe('claude-code')
  expect((await candidate(db, id)).inputs.env.FACTORY_HARNESS).toBe('codex')
  const fixture = snapshot.quick[0].repository
  await getPool().query(
    "insert into repository(full_name,reviewer) values ($1,'codex') on conflict(full_name) do update set reviewer='codex'",
    [fixture],
  )
  expect(snapshot.inputs.configs.get(fixture)?.reviewer).toBeUndefined()
  expect((await candidate(db, id)).inputs.configs.get(fixture)?.reviewer).toBe('codex')
})

it('does not activate when an evaluation loses its lease after recording evidence', async () => {
  const db = getDb()
  const { id } = await save(0, 'interrupted')
  const controller = new AbortController()
  expect(
    await evaluateConfiguration(
      db,
      id,
      async (_, digest) => {
        await measured(db, id, digest)
        controller.abort()
      },
      controller.signal,
    ),
  ).toBe(false)
  expect((await configurationView(db, 'instructions', FACTORY_REPOSITORY)).history[0].state).toBe(
    'failed',
  )
})
it('rejects an old impossible trigger filter on restore', async () => {
  const db = getDb()
  const result = await getPool().query(
    "insert into configuration_revision(repository_id,section,state,value) select id,'triggers','previous',$1 from repository where full_name='o/r' returning id",
    [{ answer: { enabled: true, associations: ['NONE'] } }],
  )
  const id = result.rows[0].id
  await expect(
    saveConfiguration(
      db,
      { repository: 'o/r', section: 'triggers', expected: id, restore: id },
      enqueue,
    ),
  ).rejects.toThrow(/filter/i)
})

it('rejects a receipt for a later setup even if that setup is still live', async () => {
  const db = getDb()
  const { id } = await save(0, 'candidate')
  const passed = await evaluateConfiguration(db, id, async () => {
    await getPool().query(
      "insert into setting(key,value) values('agent.builder.model','codex:later')",
    )
    await measured(db, id, (await candidate(db, id)).digest)
  })
  expect(passed).toBe(false)
  expect(await activeConfiguration(db, FACTORY_REPOSITORY, 'instructions')).toEqual({})
})

it('returns the selected repository permissions independently of trigger overrides', async () => {
  await getPool().query("update repository set enabled = true where full_name = 'o/r'")
  expect(await configurationView(getDb(), 'triggers', FACTORY_REPOSITORY)).toMatchObject({
    repositoryEnabled: false,
    reviewExternalPulls: false,
  })
  expect(await configurationView(getDb(), 'triggers', 'o/r')).toMatchObject({
    repositoryEnabled: true,
    reviewExternalPulls: false,
  })
  await getPool().query(
    "update repository set review_external_pulls = true where full_name = 'o/r'",
  )
  expect(await configurationView(getDb(), 'triggers', 'o/r')).toMatchObject({
    repositoryEnabled: true,
    reviewExternalPulls: true,
  })
})

it('holds a factory overlay after successful evaluation until explicit owner application', async () => {
  const db = getDb()
  const input = {
    repository: FACTORY_REPOSITORY,
    mode: 'auto',
    why: 'task feedback',
    evidence: ['task 4'],
    change: { kind: 'instruction', role: 'builder', text: 'Run focused tests' },
  }
  const actor = { proposer: 'specialist' as const, identity: 'coach' }
  const row = await proposeAdjustment(db, input, actor, enqueue)
  expect(row.state).toBe('proposed')
  const apply = () => ownerDecision(db, FACTORY_REPOSITORY, row.id, 'apply')
  await expect(apply()).rejects.toThrow(/evals:check/)
  const revision = row.revisionId!
  expect((await candidate(db, revision)).instructions.builder).toBe(input.change.text)
  expect(await evaluateConfiguration(db, revision, measured.bind(null, db))).toBe(true)
  expect(await activeConfiguration(db, FACTORY_REPOSITORY, 'instructions')).toEqual({})
  await apply()
  expect(await activeConfiguration(db, FACTORY_REPOSITORY, 'instructions')).toEqual({
    builder: input.change.text,
  })
  const second = await proposeAdjustment(db, input, actor, enqueue)
  expect(await evaluateConfiguration(db, second.revisionId!, measured.bind(null, db))).toBe(true)
  await ownerDecision(db, FACTORY_REPOSITORY, row.id, 'undo')
  await expect(ownerDecision(db, FACTORY_REPOSITORY, second.id, 'apply')).rejects.toThrow(
    /exact proposal/,
  )
})

it('refuses owner application when the evaluation measured the candidate but exited unsuccessfully', async () => {
  const db = getDb()
  vi.stubEnv('FACTORY_OWN_REPOSITORY', 'O/R')
  const row = await proposeAdjustment(
    db,
    {
      repository: 'o/r',
      mode: 'auto',
      why: 'quality',
      evidence: ['task 2'],
      change: { kind: 'instruction', role: 'planner', text: 'Include examples' },
    },
    { proposer: 'person', identity: 'owner' },
    enqueue,
  )
  expect(row.state).toBe('proposed')
  const success = await evaluateConfiguration(db, row.revisionId!, async (id, digest) => {
    await measured(db, id, digest)
    throw new Error('failed evaluation')
  })
  expect(success).toBe(false)
  await expect(ownerDecision(db, 'o/r', row.id, 'apply')).rejects.toThrow(/evals:check/)
  expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({})
})

it('holds configured fork auto instructions through the panel until evaluated and approved', async () => {
  const db = getDb()
  const submit = (body: unknown) => changeOverlay(db, overlayAction.parse(body), enqueue)
  const input = {
    action: 'propose',
    repository: 'o/r',
    mode: 'auto',
    why: 'quality',
    evidence: [],
    change: { kind: 'instruction', role: 'builder', text: 'Study failures' },
  }
  const prior = await submit({ ...input, mode: 'trial' })
  vi.stubEnv('FACTORY_OWN_REPOSITORY', 'O/R')
  const row = await submit(input)
  expect(row).toMatchObject({ state: 'proposed' })
  const apply = (id: number) => submit({ action: 'apply', repository: 'o/r', id })
  await expect(apply(prior.id)).rejects.toThrow(/requires evaluation/)
  await expect(apply(row.id)).rejects.toThrow(/evals:check/)
  const revision = enqueue.mock.calls.at(-1)![0]
  expect(await evaluateConfiguration(db, revision, measured.bind(null, db))).toBe(true)
  await measureOverlays(db)
  expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({})
  await apply(row.id)
  expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({
    builder: 'Study failures',
  })
})
