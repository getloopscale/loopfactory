import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { eq } from 'drizzle-orm'
import { getStorageManager } from 'loopzero/server/storage'
import { beforeAll, beforeEach, afterAll, expect, it, vi } from 'vitest'
import { FakeGithub } from '../../test/fake-github'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, repository, task, stageEvent } from '../db/schema'
import { jobBackend } from './job-backend'
import { mergeTask, queueApproval, mergeDetailOf } from './merge-task'
import { evaluateChange } from './evaluate-change'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query('truncate task,ingress,loopzero_jobs,repository restart identity cascade')
})
afterAll(() => getStorageManager().dispose())

async function queue(n = 1, mode: 'trial' | 'auto' = 'auto') {
  const db = getDb()
  const [source] = await db
    .insert(ingress)
    .values({
      deliveryId: 'evaluation-' + n,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'test',
    })
    .returning()
  const repository = 'o/repo'
  const [row] = await db
    .insert(task)
    .values({ repository, issueNumber: n, issueTitle: 'Test', ingressId: source.id })
    .returning()
  const sha = 'a'.repeat(40),
    branch = 'factory/' + n,
    base = 'b'.repeat(40)
  const githubApi = new FakeGithub()
  githubApi.repo(repository).prepare()
  githubApi.repo(repository).heads.set(branch, sha)
  const github = { installationToken: async () => ({ token: 'token', expiresAt: new Date() }) }
  const deps = { db, github, githubApi, evaluationMode: 'auto' as const }
  await queueApproval(
    row.id,
    {
      sha,
      branch,
      attempts: 1,
      costUsd: 1,
      agentSummary: 'test',
      reviewer: 'test',
      issueTitle: 'test',
      title: 'test',
      pullRequestBody: 'Approved',
    },
    { base, integration: 'workspace', mode, paths: ['src/server/factory/review.ts'] },
  )
  const [event] = await db.select().from(stageEvent).where(eq(stageEvent.taskId, row.id))
  return { input: { taskId: row.id, eventId: event.id, sha }, deps }
}

it('leases only one evaluation at a time and releases the second after completion', async () => {
  const first = await queue(),
    second = await queue(2)
  const backend = jobBackend()
  const [job] = await backend.dequeue({})
  expect(job.input).toEqual(first.input)
  expect(await backend.dequeue({})).toEqual([])
  await backend.ack(job.jobId, job)
  expect((await backend.dequeue({}))[0].input).toEqual(second.input)
})

it('records a complete automatic pass once and enters merge without a handoff', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  const record = vi.fn()
  const run = vi.fn(async () => ({ record, reasons: [], costNotes: ['cost note'] }))
  await evaluateChange(deps, input, run)
  await evaluateChange(deps, input, run)
  expect(run).toHaveBeenCalledTimes(1)
  expect(record).toHaveBeenCalledTimes(1)
  expect((await mergeDetailOf(deps.db, input.taskId))?.pullRequestBody).toContain('cost note')
  expect(
    (await getPool().query("select input from loopzero_jobs where name='merge-task'")).rows,
  ).toEqual([{ input: { taskId: input.taskId, sha: input.sha } }])
  expect(await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))).toEqual([])
})

it.each(['trial', 'refused', 'startup', 'moved', 'receipt'])(
  'hands over %s with the comparison',
  async (kind) => {
    const { deps, input } = await queue(1, kind === 'trial' ? 'trial' : 'auto')
    await jobBackend().dequeue({})
    const record = vi.fn(() => {
      if (kind === 'receipt') throw new Error('disk')
    })
    if (kind === 'moved') deps.githubApi.repo('o/repo').heads.set('factory/1', 'different')
    await evaluateChange(deps, input, async () => {
      if (kind === 'startup') throw new Error('no sandbox')
      return { record, reasons: kind === 'refused' ? ['regression'] : [], costNotes: ['reported'] }
    })
    const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      cause: 'agent_configuration',
      comparison: { reasons: kind === 'refused' ? ['regression'] : expect.any(Array) },
    })
    expect(deps.githubApi.callsTo('openPullRequest')[0][0]).toMatchObject({ draft: true })
    expect(await mergeDetailOf(deps.db, input.taskId)).toBeUndefined()
    if (kind !== 'receipt') expect(record).not.toHaveBeenCalled()
  },
)

it('cannot publish a result after cancellation or a replacement review', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  const record = vi.fn()
  await evaluateChange(deps, input, async () => {
    await deps.db.insert(stageEvent).values({ taskId: input.taskId, stage: 'review' })
    return { record, reasons: [], costNotes: [] }
  })
  await deps.db.update(task).set({ stage: 'cancelled' })
  await evaluateChange(deps, input, async () => ({ record, reasons: [], costNotes: [] }))
  expect(record).not.toHaveBeenCalled()
  expect(await mergeDetailOf(deps.db, input.taskId)).toBeUndefined()
})

it('turning evaluation off while queued prevents running or merging the approval', async () => {
  const { deps, input } = await queue()
  const run = vi.fn()
  await evaluateChange({ ...deps, evaluationMode: 'off' }, input, run)
  expect(run).not.toHaveBeenCalled()
  const [row] = await deps.db.select().from(task)
  expect(row.stage).toBe('handoff')
})

it.each(['openPullRequest', 'commentOnIssue', 'installationToken'] as const)(
  'keeps the refusal when %s fails and the job returns',
  async (method) => {
    const { deps, input } = await queue()
    if (method === 'installationToken')
      vi.spyOn(deps.github, method).mockRejectedValueOnce(new Error('offline'))
    else vi.spyOn(deps.githubApi, method).mockRejectedValueOnce(new Error('offline'))
    const run = vi.fn(async () => ({ reasons: ['regression'], costNotes: ['provider'] }))
    await evaluateChange(deps, input, run)
    await evaluateChange(deps, input, run)
    expect(run).toHaveBeenCalledOnce()
    const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      cause: 'agent_configuration',
      comparison: { reasons: ['regression'], costNotes: ['provider'] },
      publicationError: expect.any(String),
    })
  },
)
it('records the handover pre-release delivery', async () => {
  const { deps, input } = await queue()
  await evaluateChange(deps, input, async () => ({ reasons: ['regression'], costNotes: [] }))
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event.detail).toMatchObject({ preRelease: expect.any(String) })
})

it('rejects a worker returning after recovery persisted its refusal', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  const record = vi.fn()
  let pause!: () => void, release!: () => void
  const paused = new Promise<void>((resolve) => {
    pause = resolve
  })
  const resume = new Promise<void>((resolve) => {
    release = resolve
  })
  vi.spyOn(deps.githubApi, 'openPullRequest').mockImplementationOnce(async () => {
    pause()
    await resume
    throw new Error('offline')
  })
  let recovery: Promise<void> | undefined
  await evaluateChange(deps, input, async () => {
    recovery = evaluateChange(deps, input, async () => ({
      reasons: ['worker stopped'],
      costNotes: [],
    }))
    await paused
    return { record, reasons: [], costNotes: [] }
  })
  release()
  await recovery
  expect(record).not.toHaveBeenCalled()
  expect(await mergeDetailOf(deps.db, input.taskId)).toBeUndefined()
  expect((await deps.db.select().from(task))[0].stage).toBe('handoff')
})
it('rejects a pass that lost its queue lease during the final head check', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  const record = vi.fn()
  vi.spyOn(deps.githubApi, 'branchHead').mockImplementationOnce(async () => {
    await getPool().query("update loopzero_jobs set locked_until=now()-interval '1 minute'")
    return input.sha
  })
  await evaluateChange(deps, input, async () => ({ record, reasons: [], costNotes: [] }))
  expect(record).not.toHaveBeenCalled()
  expect(await mergeDetailOf(deps.db, input.taskId)).toBeUndefined()
})

it.each(['head', 'branch', 'during checks', 'cancelled', 'unchanged'])(
  'rechecks the evaluated base at merge delivery (%s)',
  async (change) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
    const repo = deps.githubApi.repo('o/repo')
    if (change === 'head') repo.heads.set('workspace', 'c'.repeat(40))
    if (change === 'branch') {
      repo.heads.set('other', 'b'.repeat(40))
      await deps.db.insert(repository).values({ fullName: 'o/repo', baseBranch: 'other' })
    }
    if (change === 'during checks' || change === 'cancelled')
      vi.spyOn(deps.githubApi, 'requiredChecks').mockImplementationOnce(async () => {
        if (change === 'cancelled') await deps.db.update(task).set({ stage: 'cancelled' })
        else repo.heads.set('workspace', 'c'.repeat(40))
        return []
      })
    await mergeTask(deps, input.taskId, input.sha)
    expect(deps.githubApi.callsTo('mergePullRequest')).toHaveLength(change === 'unchanged' ? 1 : 0)
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
    const [row] = await deps.db.select().from(task)
    expect(row.stage).toBe(
      change === 'unchanged' ? 'done' : change === 'cancelled' ? 'cancelled' : 'handoff',
    )
  },
)

it('does not authorize a future merge on an unpinned CI base', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  deps.githubApi.repo('o/repo').required.set('workspace', ['check'])
  await mergeTask(deps, input.taskId, input.sha)
  expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
  const [done] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'done'))
  expect(done.detail).toMatchObject({ evaluatedBase: { branch: 'workspace', sha: 'b'.repeat(40) } })
})

it('refuses a replacement integration branch even on the same commit during evaluation', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  const record = vi.fn()
  await evaluateChange(deps, input, async () => {
    deps.githubApi.repo('o/repo').heads.set('other', 'b'.repeat(40))
    await deps.db.insert(repository).values({ fullName: 'o/repo', baseBranch: 'other' })
    return { record, reasons: [], costNotes: [] }
  })
  expect(record).not.toHaveBeenCalled()
  expect(await mergeDetailOf(deps.db, input.taskId)).toBeUndefined()
})

it('leaves a replacement approval for its own merge delivery even at the same SHA', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  const detail = (await mergeDetailOf(deps.db, input.taskId))!
  vi.spyOn(deps.github, 'installationToken').mockImplementationOnce(async () => {
    await deps.db.insert(stageEvent).values({
      taskId: input.taskId,
      stage: 'merge',
      detail: { ...detail, evaluatedBase: { branch: 'workspace', sha: 'c'.repeat(40) } },
    })
    return { token: 'token', expiresAt: new Date() }
  })
  expect(await mergeTask(deps, input.taskId, input.sha)).toMatchObject({ status: 'skipped' })
  expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
  expect((await deps.db.select().from(task))[0].stage).toBe('merge')
})

it('rechecks the repository setting after the last remote head read', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  let reads = 0
  deps.githubApi.before('branchHead', async (call) => {
    if (call.args[0] === 'workspace' && ++reads === 2)
      await deps.db.insert(repository).values({ fullName: 'o/repo', baseBranch: 'other' })
  })
  await mergeTask(deps, input.taskId, input.sha)
  expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
  expect((await deps.db.select().from(task))[0].stage).toBe('handoff')
})

it('holds the same repository lock from the last evaluated base read through the merge', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  const locked: boolean[] = []
  const probe = async () => {
    const result = await getPool().query(
      "select pg_try_advisory_xact_lock(hashtext('integration:o/repo')) as free",
    )
    locked.push(!result.rows[0].free)
  }
  deps.githubApi.before('branchHead', async (call) => {
    if (call.args[0] === 'workspace') await probe()
  })
  deps.githubApi.before('mergePullRequest', probe)
  await mergeTask(deps, input.taskId, input.sha)
  await probe()
  expect(locked).toEqual([false, true, true, false])
})

it('refuses a pass while GitHub can independently advance its base', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  deps.githubApi.repo('o/repo').pullRequest({
    number: 10,
    headRef: 'factory/10',
    baseRef: 'workspace',
    autoMerge: true,
  })
  await mergeTask(deps, input.taskId, input.sha)
  expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
  expect((await deps.db.select().from(task))[0].stage).toBe('handoff')
})
