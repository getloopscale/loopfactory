import { detect } from './supervise'
import { withdrawTask } from '../ingest/withdraw'
import { createJobRunner, type JobDefinition } from 'loopzero/server/jobs'
import evaluationJob from '../jobs/evaluate-change'
import mergeJob from '../jobs/merge-task'
import * as jobDeps from './job-deps'
import { FakeSandbox } from './fake-sandbox'
import * as evaluation from '../evals/evaluation'
import { createGithubApp } from '../github/app'
import * as github from '../github/pulls'
import * as factory from './deps'
import { compareWithBaseline } from '../evals/compare'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { eq } from 'drizzle-orm'
import { getStorageManager } from 'loopzero/server/storage'
import { beforeAll, beforeEach, afterAll, afterEach, expect, it, vi } from 'vitest'
import { FakeGithub } from '../../test/fake-github'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, promotionWait, repository, task, stageEvent } from '../db/schema'
import { jobBackend } from './job-backend'
import { mergeTask, queueApproval, mergeDetailOf } from './merge-task'
import { evaluateChange } from './evaluate-change'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query(
    'truncate task,ingress,loopzero_jobs,repository,promotion_wait restart identity cascade',
  )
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
  expect((await mergeDetailOf(deps.db, input.taskId))?.evaluationReport).toContain('cost note')
  expect(
    (await getPool().query("select input from loopzero_jobs where name='merge-task'")).rows,
  ).toEqual([{ input: { taskId: input.taskId, sha: input.sha, eventId: expect.any(Number) } }])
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
      return {
        record: kind === 'trial' ? undefined : record,
        reasons: kind === 'refused' ? ['regression'] : [],
        costNotes: ['reported'],
      }
    })
    const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      cause: 'agent_configuration',
      comparison: { reasons: kind === 'refused' ? ['regression'] : expect.any(Array) },
    })
    expect(deps.githubApi.callsTo('openPullRequest')[0][0]).toMatchObject({ draft: true })
    expect(await mergeDetailOf(deps.db, input.taskId)).toBeUndefined()
    if (kind === 'trial')
      expect(event.detail).toMatchObject({ comparison: { ok: true, reasons: [] } })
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

async function deliverMerge(
  { deps, input }: Awaited<ReturnType<typeof queue>>,
  signal?: AbortSignal,
) {
  const { rows } = await getPool().query(
    "select input from loopzero_jobs where name='merge-task' and completed_at is null order by (input->>'eventId')::int desc limit 1",
  )
  const queued = rows[0].input as typeof input
  expect(queued).toEqual({ ...input, eventId: expect.any(Number) })
  return mergeTask(deps, queued.taskId, queued.sha, queued.eventId, signal)
}

it.each(['evaluation', 'merge'])(
  'queues the same approved head again if the base moves during %s',
  async (stage) => {
    const { deps, input } = await queue()
    const backend = jobBackend()
    const [job] = await backend.dequeue({})
    const record = vi.fn()
    const moved = 'c'.repeat(40)
    const repo = deps.githubApi.repo('o/repo')
    await evaluateChange(deps, input, async () => {
      if (stage === 'evaluation') repo.heads.set('workspace', moved)
      return { record, reasons: [], costNotes: ['stale report'] }
    })
    await backend.ack(job.jobId, job)
    if (stage === 'merge') {
      const [merge] = await backend.dequeue({})
      repo.heads.set('workspace', moved)
      await deliverMerge({ deps, input })
      await backend.ack(merge.jobId, merge)
    }
    expect(record).toHaveBeenCalledTimes(stage === 'evaluation' ? 0 : 1)
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
    expect((await deps.db.select().from(task))[0].stage).toBe('review')
    const [next] = await backend.dequeue({})
    expect(next.input).toEqual({ ...input, eventId: expect.any(Number) })
    const retry = next.input as typeof input
    expect(retry.eventId).not.toBe(input.eventId)
    const rerun = vi.fn(async () => ({ record, reasons: [], costNotes: ['fresh report'] }))
    await evaluateChange(deps, retry, rerun)
    expect(rerun).toHaveBeenCalledWith(
      'o/repo',
      expect.objectContaining({
        evaluation: expect.objectContaining({
          base: moved,
          paths: ['src/server/factory/review.ts'],
        }),
        work: expect.objectContaining({ sha: input.sha, pullRequestBody: 'Approved' }),
      }),
    )
    await deliverMerge({ deps, input })
    expect(deps.githubApi.callsTo('mergePullRequest')).toHaveLength(1)
    expect(deps.githubApi.callsTo('openPullRequest')[0][0]).toMatchObject({
      body: expect.stringContaining('fresh report'),
    })
  },
)

it('uses the ordinary pinned auto-merge path when CI is required', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  deps.githubApi.repo('o/repo').required.set('workspace', ['check'])
  await deliverMerge({ deps, input })
  expect(deps.githubApi.callsTo('enableAutoMerge')).toHaveLength(1)
  expect((await deps.db.select().from(task))[0].awaitingCiSha).toBe(input.sha)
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
      detail: { ...detail, evaluated: { ...detail.evaluated, base: 'c'.repeat(40) } },
    })
    return { token: 'token', expiresAt: new Date() }
  })
  expect(await deliverMerge({ deps, input })).toMatchObject({ status: 'skipped' })
  expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
  expect((await deps.db.select().from(task))[0].stage).toBe('merge')
})

it('rechecks the repository setting after the last remote head read', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  let reads = 0
  deps.githubApi.before('branchHead', async (call) => {
    if (call.args[0] === 'workspace' && ++reads === 1)
      await deps.db.insert(repository).values({ fullName: 'o/repo', baseBranch: 'other' })
  })
  await deliverMerge({ deps, input })
  expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
  expect((await deps.db.select().from(task))[0].stage).toBe('handoff')
})

it.each(['openPullRequest', 'requiredChecks'] as const)(
  'requeues a moved base during %s before authorizing GitHub',
  async (method) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
    const repo = deps.githubApi.repo('o/repo')
    if (method === 'requiredChecks') repo.required.set('workspace', ['check'])
    const base = 'd'.repeat(40)
    deps.githubApi.before(method, async () => {
      repo.heads.set('workspace', base)
    })
    await deliverMerge({ deps, input })
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
    expect((await deps.db.select().from(task))[0].stage).toBe('review')
    const reviews = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'review'))
    expect(reviews).toHaveLength(2)
    expect(reviews.find((r) => r.id !== input.eventId)?.detail).toMatchObject({
      evaluation: { base },
      work: { sha: input.sha },
    })
    expect(
      (await getPool().query("select id from loopzero_jobs where name='evaluate-change'")).rows,
    ).toHaveLength(2)
  },
)

it.each(['branchHead', 'openPullRequest', 'requiredChecks'] as const)(
  'leaves a replacement approval untouched during %s',
  async (method) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
    const detail = await mergeDetailOf(deps.db, input.taskId)
    deps.githubApi.before(method, async () => {
      await deps.db.insert(stageEvent).values({ taskId: input.taskId, stage: 'merge', detail })
    })
    expect(await deliverMerge({ deps, input })).toMatchObject({ status: 'skipped' })
    if (method === 'branchHead') expect(deps.githubApi.callsTo('openPullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
  },
)

it.each(['cancelled', 'moved'] as const)(
  'does not integrate when %s during the last checks',
  async (change) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
    deps.githubApi.before('requiredChecks', async () => {
      if (change === 'cancelled') await deps.db.update(task).set({ stage: 'cancelled' })
      else deps.githubApi.repo('o/repo').heads.set('factory/1', 'd'.repeat(40))
    })
    await deliverMerge({ deps, input })
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect((await deps.db.select().from(task))[0].stage).toBe(
      change === 'cancelled' ? 'cancelled' : 'handoff',
    )
  },
)

it('does not fail a replacement approval when an old head read throws', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  const detail = await mergeDetailOf(deps.db, input.taskId)
  deps.githubApi.before('branchHead', async () => {
    await deps.db.insert(stageEvent).values({ taskId: input.taskId, stage: 'merge', detail })
    throw new Error('offline')
  })
  expect(await deliverMerge({ deps, input })).toMatchObject({ status: 'skipped' })
  expect((await deps.db.select().from(task))[0].stage).toBe('merge')
})

it('keeps the comparison refusal alongside a startup failure in the handover', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  const comparison = compareWithBaseline([], {
    commit: input.sha,
    ranAt: '',
    setup: {},
    results: [],
  })
  await evaluateChange(deps, input, async () => ({
    comparison,
    reasons: ['Could not start'],
    costNotes: ['provider note'],
  }))
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event.detail).toMatchObject({
    cause: 'agent_configuration',
    comparison: {
      ...comparison,
      reasons: expect.arrayContaining([...comparison.reasons, 'Could not start']),
      costNotes: ['provider note'],
    },
  })
})

it('hands over the evaluation report if the last base read is unavailable', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({
    record: vi.fn(),
    reasons: [],
    costNotes: ['provider cost'],
  }))
  deps.githubApi.before('openPullRequest', async () => {
    deps.githubApi.fail('branchHead', new Error('private'), { times: 1 })
  })
  await deliverMerge({ deps, input })
  const [handover] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(handover?.detail).toMatchObject({
    cause: 'agent_configuration',
    reason: expect.stringContaining('provider cost'),
    comparison: {
      ok: false,
      costNotes: ['provider cost'],
      reasons: [expect.stringContaining('confirm')],
    },
  })
  expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
})

async function heldMerge(required: boolean) {
  const { deps, input } = await queue()
  const backend = jobBackend()
  const [evaluation] = await backend.dequeue({})
  await evaluateChange(deps, input, async () => ({
    record: vi.fn(),
    reasons: [],
    costNotes: ['provider cost'],
  }))
  await backend.ack(evaluation.jobId, evaluation)
  const [merge] = await backend.dequeue({})
  const repo = deps.githubApi.repo('o/repo')
  if (required) repo.required.set('workspace', ['check'])
  await deps.db.insert(promotionWait).values({
    repository: 'o/repo',
    pullRequestNumber: 50,
    pullRequestUrl: 'https://github.com/o/repo/pull/50',
    sha: 'b'.repeat(40),
    holdUntil: new Date(Date.now() + 60000),
  })
  await deliverMerge({ deps, input })
  await backend.ack(merge.jobId, merge)
  expect((await deps.db.select().from(task))[0]).toMatchObject({
    stage: 'merge',
    integrationHeld: false,
    awaitingCiSha: null,
  })
  expect(await backend.dequeue({})).toEqual([])
  expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
  expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
  await deps.db.delete(promotionWait)
  await getPool().query(
    "update loopzero_jobs set available_at=now() where name='merge-task' and completed_at is null",
  )
  const [retry] = await backend.dequeue({})
  expect(retry.input).toMatchObject({ taskId: input.taskId, sha: input.sha })
  return { deps, input, repo, retry: retry.input as typeof input }
}

it.each([false, true])(
  're-evaluates a moved base after a hold (requires CI: %s)',
  async (required) => {
    const { deps, input, repo } = await heldMerge(required)
    const moved = 'e'.repeat(40)
    repo.heads.set('workspace', moved)
    await deliverMerge({ deps, input })
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
    expect((await deps.db.select().from(task))[0].stage).toBe('review')
    const [next] = await jobBackend().dequeue({})
    const [review] = await deps.db
      .select()
      .from(stageEvent)
      .where(eq(stageEvent.id, (next.input as typeof input).eventId))
    expect(review.detail).toMatchObject({ evaluation: { base: moved }, work: { sha: input.sha } })
  },
)

it.each([false, true])(
  'authorizes an unchanged head only once after a hold (requires CI: %s)',
  async (required) => {
    const { deps, input } = await heldMerge(required)
    await deliverMerge({ deps, input })
    await deliverMerge({ deps, input })
    expect(deps.githubApi.callsTo('mergePullRequest')).toHaveLength(required ? 0 : 1)
    expect(deps.githubApi.callsTo('enableAutoMerge')).toHaveLength(required ? 1 : 0)
    expect((await deps.db.select().from(task))[0]).toMatchObject({
      stage: 'done',
      integrationHeld: false,
      awaitingCiSha: required ? input.sha : null,
    })
  },
)

it.each(['cancelled', 'work moved', 'replaced'] as const)(
  'refuses a held approval after %s',
  async (change) => {
    const { deps, input, repo } = await heldMerge(true)
    if (change === 'cancelled') await deps.db.update(task).set({ stage: 'cancelled' })
    if (change === 'work moved') repo.heads.set('factory/1', 'f'.repeat(40))
    if (change === 'replaced')
      await deps.db.insert(stageEvent).values({
        taskId: input.taskId,
        stage: 'merge',
        detail: await mergeDetailOf(deps.db, input.taskId),
      })
    await deliverMerge({ deps, input })
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
  },
)

it('pins the evaluated merge job to its event even for a replacement of the same SHA', async () => {
  const { deps, input } = await queue()
  const [job] = await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  await jobBackend().ack(job.jobId, job)
  const [merge] = await jobBackend().dequeue({})
  const [approval] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'merge'))
  const queued = merge.input as typeof input
  expect(queued.eventId).toBe(approval.id)
  await deps.db
    .insert(stageEvent)
    .values({ taskId: input.taskId, stage: 'merge', detail: approval.detail })
  expect(await mergeTask(deps, queued.taskId, queued.sha, queued.eventId)).toMatchObject({
    status: 'skipped',
  })
  expect(deps.githubApi.callsTo('openPullRequest')).toEqual([])
})

it.each([true, false])(
  'a redelivered merge cannot fail a replacement of the same evaluated head (pinned: %s)',
  async (pinned) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
    const [approval] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'merge'))
    await deps.db
      .insert(stageEvent)
      .values({ taskId: input.taskId, stage: 'merge', detail: approval.detail })
    const job = (await import('../jobs/merge-task')).default
    const handler = job.handler as (ctx: unknown) => Promise<void>
    await handler({
      input: { taskId: input.taskId, sha: input.sha, eventId: pinned ? approval.id : undefined },
      attempt: 2,
    })
    expect((await deps.db.select().from(task))[0].stage).toBe('merge')
  },
)

it('rechecks the evaluated base inside the existing direct merge row lock', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  let checked = false
  deps.githubApi.before('requiredChecks', async () => {
    deps.githubApi.before('branchHead', async (call) => {
      if (call.args[0] !== 'workspace') return
      await expect(
        getPool().query('select id from task where id=$1 for update nowait', [input.taskId]),
      ).rejects.toMatchObject({ code: '55P03' })
      checked = true
      deps.githubApi.repo('o/repo').heads.set('workspace', 'd'.repeat(40))
    })
  })
  await deliverMerge({ deps, input })
  expect(checked).toBe(true)
  expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
  expect((await deps.db.select().from(task))[0].stage).toBe('review')
})

it('a legacy job without an event cannot take an evaluated approval', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  expect(await mergeTask(deps, input.taskId, input.sha)).toMatchObject({ status: 'skipped' })
  expect(deps.githubApi.callsTo('openPullRequest')).toEqual([])
})

it.each([false, true])(
  'a held merge losing its lease cannot authorize GitHub (requires CI: %s)',
  async (required) => {
    const { deps, input, retry } = await heldMerge(required)
    const controller = new AbortController()
    deps.githubApi.before('requiredChecks', async () => {
      controller.abort()
    })
    const result = await mergeTask(deps, input.taskId, input.sha, retry.eventId, controller.signal)
    expect(result).toMatchObject({ status: 'handoff', reason: expect.stringContaining('lease') })
    expect((await deps.db.select().from(task))[0].stage).toBe('handoff')
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
  },
)

it.each(['moved', 'unavailable', 'deferred'] as const)(
  'restores the draft and keeps its URL when the base is %s after opening',
  async (change) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({
      record: vi.fn(),
      reasons: [],
      costNotes: ['cost'],
    }))
    const repo = deps.githubApi.repo('o/repo')
    const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
    deps.githubApi.before('openPullRequest', async () => {
      if (change === 'moved') repo.heads.set('workspace', 'e'.repeat(40))
      if (change === 'unavailable')
        deps.githubApi.fail('branchHead', new Error('offline'), { times: 1 })
    })
    if (change === 'deferred')
      await deps.db.insert(promotionWait).values({
        repository: 'o/repo',
        pullRequestNumber: 50,
        pullRequestUrl: 'https://github.com/o/repo/pull/50',
        sha: 'b'.repeat(40),
        holdUntil: new Date(Date.now() + 60000),
      })
    await deliverMerge({ deps, input })
    expect(pull).toMatchObject({ draft: true, autoMerge: false })
    expect((await deps.db.select().from(task))[0]).toMatchObject({
      stage: change === 'moved' ? 'review' : change === 'deferred' ? 'merge' : 'handoff',
      pullRequestUrl: pull.url,
    })
  },
)

it.each(['readPullRequest', 'disableAutoMerge', 'convertToDraft'] as const)(
  'retries a failed %s before completing the refusal without evaluating twice',
  async (method) => {
    const { deps, input } = await queue()
    const pull = deps.githubApi
      .repo('o/repo')
      .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
    deps.githubApi.fail(method, new Error('offline'), { times: 1 })
    const second = await queue(2)
    const backend = jobBackend()
    const [job] = await backend.dequeue({})
    const comparison = compareWithBaseline([], {
      commit: input.sha,
      ranAt: '',
      setup: {},
      results: [],
    })
    const run = vi.fn(async () => ({
      comparison,
      reasons: ['Evaluation timed out'],
      costNotes: ['provider note'],
    }))
    await expect(evaluateChange(deps, input, run)).rejects.toThrow()
    expect(pull.autoMerge && !pull.draft).toBe(false)
    expect((await deps.db.select().from(task).where(eq(task.id, input.taskId)))[0]).toMatchObject({
      stage: 'review',
      pullRequestUrl: pull.url,
    })
    await evaluateChange(deps, input, run)
    expect(run).toHaveBeenCalledOnce()
    expect(pull).toMatchObject({ draft: true, autoMerge: false })
    const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      cause: 'agent_configuration',
      comparison: {
        ...comparison,
        ok: false,
        reasons: expect.arrayContaining(['Evaluation timed out', ...comparison.reasons]),
        costNotes: ['provider note'],
      },
    })
    await backend.ack(job.jobId, job)
    expect((await backend.dequeue({}))[0].input).toEqual(second.input)
  },
)

it('records the pull URL and fails safely if a moved base cannot be held', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  const repo = deps.githubApi.repo('o/repo')
  deps.githubApi.before('openPullRequest', async () => {
    repo.heads.set('workspace', 'e'.repeat(40))
  })
  deps.githubApi.fail('convertToDraft', new Error('offline'), { times: 1 })
  await deliverMerge({ deps, input })
  expect((await deps.db.select().from(task))[0]).toMatchObject({
    stage: 'failed',
    pullRequestUrl: repo.pulls[0].url,
  })
})

it('restores the known draft before requeueing a base that moved during evaluation', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  const repo = deps.githubApi.repo('o/repo')
  const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  await deps.db.update(task).set({ pullRequestUrl: pull.url }).where(eq(task.id, input.taskId))
  repo.heads.set('workspace', 'd'.repeat(40))
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  expect(pull).toMatchObject({ draft: true, autoMerge: false })
  expect((await deps.db.select().from(task))[0]).toMatchObject({
    stage: 'review',
    pullRequestUrl: pull.url,
  })
})

it('holds an existing evaluated pull when publishing its report fails before validation', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  const pull = deps.githubApi
    .repo('o/repo')
    .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  deps.githubApi.fail('commentOnIssue', new Error('offline'), { times: 1 })
  await deliverMerge({ deps, input })
  expect(pull).toMatchObject({ draft: true, autoMerge: false })
  expect((await deps.db.select().from(task))[0]).toMatchObject({
    stage: 'failed',
    pullRequestUrl: pull.url,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function evaluationWorker() {
  const { deps, input } = await queue()
  vi.stubEnv('FACTORY_EVALUATION_MODE', 'auto')
  vi.spyOn(factory, 'githubAppFromEnv').mockReturnValue({
    ...createGithubApp({ appId: 'test', privateKey: 'test', fetch: vi.fn() }),
    ...deps.github,
  })
  vi.spyOn(github, 'createGithubApi').mockReturnValue(deps.githubApi)
  const comparison = compareWithBaseline([], {
    commit: input.sha,
    ranAt: '',
    setup: {},
    results: [],
  })
  const refusal = { comparison, reasons: ['Evaluation timed out'], costNotes: ['provider note'] }
  const run = vi.spyOn(evaluation, 'evaluate').mockResolvedValue(refusal)
  const runner = createJobRunner(jobBackend(), [evaluationJob as JobDefinition])
  const retry = async () => {
    const pending = await getPool().query(
      "update loopzero_jobs set available_at=now() where name='evaluate-change' and failed_at is null and completed_at is null returning attempts",
    )
    expect(pending.rows).toEqual([{ attempts: 1 }])
    expect(await runner.tick()).toBe(1)
    expect((await getPool().query('select name from loopzero_jobs')).rows).toEqual([])
    expect((await deps.db.select().from(task))[0].stage).toBe('handoff')
    const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({ cause: 'agent_configuration' })
    return event.detail
  }
  return { deps, runner, run, refusal, retry }
}

it.each([
  'before start',
  'evaluation',
  'branchHead',
  'convertToDraft',
  'openPullRequest',
  'commentOnIssue',
  'createRelease',
] as const)(
  'recovers the outstanding approval when the lease expires at %s before another claim',
  async (at) => {
    const { deps, runner, run, refusal, retry } = await evaluationWorker()
    const record = vi.fn()
    const expire = async () => {
      const signal = run.mock.calls[0][3]
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
    }
    if (at === 'evaluation')
      run.mockImplementationOnce(async () => {
        await expire()
        return refusal
      })
    if (at === 'convertToDraft') {
      const repo = deps.githubApi.repo('o/repo')
      const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
      await deps.db.update(task).set({ pullRequestUrl: pull.url })
      repo.heads.set('workspace', 'd'.repeat(40))
    }
    if (at === 'branchHead' || at === 'before start' || at === 'convertToDraft')
      run.mockResolvedValueOnce({ reasons: [], costNotes: [], record })
    if (at !== 'before start' && at !== 'evaluation') deps.githubApi.before(at, expire)
    expect(await runner.tick({ lockSeconds: at === 'before start' ? 0 : 1 })).toBe(1)
    expect(record).not.toHaveBeenCalled()
    const event = await retry()
    if (at === 'branchHead' || at === 'convertToDraft')
      expect(event).toMatchObject({ comparison: { reasons: ['Evaluation lease lost'] } })
    else if (at !== 'before start')
      expect(event).toMatchObject({
        comparison: {
          ...refusal.comparison,
          reasons: expect.arrayContaining(['Evaluation timed out']),
          costNotes: refusal.costNotes,
        },
      })
    expect(run.mock.calls.length).toBeLessThanOrEqual(1)
  },
)

it.each(['readPullRequest', 'disableAutoMerge', 'convertToDraft'] as const)(
  'hands over the saved comparison after repeated %s failures',
  async (method) => {
    const { deps, runner, run, refusal, retry } = await evaluationWorker()
    const pull = deps.githubApi.repo('o/repo').pullRequest({
      headRef: 'factory/1',
      baseRef: 'workspace',
      autoMerge: true,
    })
    deps.githubApi.fail(method, new Error('offline'), { times: 2 })
    expect(await runner.tick()).toBe(1)
    expect(await retry()).toMatchObject({
      pullRequestUrl: pull.url,
      publicationError: expect.stringContaining('could not be secured'),
      reason: expect.stringContaining('could not be secured'),
      comparison: {
        ...refusal.comparison,
        reasons: expect.arrayContaining(['Evaluation timed out']),
        costNotes: refusal.costNotes,
      },
    })
    expect(pull).toMatchObject({ draft: true, autoMerge: false, merged: false })
    expect(run).toHaveBeenCalledOnce()
  },
)

it('finishes the saved handover even when the recovery lease expires during publication', async () => {
  const { deps, runner, run, refusal } = await evaluationWorker()
  deps.githubApi
    .repo('o/repo')
    .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  deps.githubApi.fail('readPullRequest', new Error('offline'), { times: 1 })
  await runner.tick()
  await getPool().query('update loopzero_jobs set available_at=now()')
  await runner.tick({ lockSeconds: 0 })
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event?.detail).toMatchObject({
    cause: 'agent_configuration',
    publicationError: expect.stringContaining('could not be secured'),
    comparison: { costNotes: refusal.costNotes },
  })
  expect(run).toHaveBeenCalledOnce()
})

it('hands over the comparison even when the GitHub App cannot start', async () => {
  const { deps, runner, refusal } = await evaluationWorker()
  vi.mocked(factory.githubAppFromEnv).mockImplementation(() => {
    throw new Error('private')
  })
  await runner.tick()
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event?.detail).toMatchObject({
    cause: 'agent_configuration',
    publicationError: expect.any(String),
    comparison: { costNotes: refusal.costNotes },
  })
  expect(JSON.stringify(event)).not.toContain('private')
})

it('publishes a refusal saved while recovery was starting', async () => {
  const { deps, input } = await queue()
  const backend = jobBackend()
  await backend.dequeue({})
  await getPool().query("update loopzero_jobs set locked_until=now()-interval '1 minute'")
  const [second] = await backend.dequeue({})
  const transaction = deps.db.transaction.bind(deps.db)
  vi.spyOn(deps.db, 'transaction').mockImplementationOnce(async (fn) => {
    await getPool().query(
      "update stage_event set detail = detail || jsonb_build_object('refused', $1::jsonb) where id=$2",
      [JSON.stringify({ reasons: ['regression'], costNotes: ['saved'] }), input.eventId],
    )
    return transaction(fn)
  })
  const run = vi.fn()
  await evaluateChange(deps, input, run, new AbortController().signal, second.attempts)
  await backend.ack(second.jobId, second)
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event?.detail).toMatchObject({
    cause: 'agent_configuration',
    comparison: { reasons: ['regression'], costNotes: ['saved'] },
  })
  expect(run).not.toHaveBeenCalled()
})

it('keeps recovery available even if GitHub reports a non-retryable publication failure', async () => {
  const { deps, runner, retry } = await evaluationWorker()
  deps.githubApi
    .repo('o/repo')
    .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  deps.githubApi.fail(
    'disableAutoMerge',
    Object.assign(new Error('private'), { nonRetryable: true }),
    { times: 2 },
  )
  await runner.tick()
  expect(await retry()).toMatchObject({
    publicationError: expect.stringContaining('could not be secured'),
  })
})

it('preserves a pull URL learned during the final failed publication', async () => {
  const { deps, runner, retry } = await evaluationWorker()
  const pull = deps.githubApi
    .repo('o/repo')
    .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  await runner.tick({ lockSeconds: 0 })
  deps.githubApi.before('openPullRequest', async () => {
    await deps.db.update(task).set({ pullRequestUrl: pull.url })
    throw new Error('offline')
  })
  expect(await retry()).toMatchObject({
    pullRequestUrl: pull.url,
    publicationError: expect.stringContaining('could not be secured'),
  })
})

it('settles an expired evaluated merge before the runner acknowledges its unreplaced token', async () => {
  const { deps, input } = await queue()
  const backend = jobBackend()
  const [evaluation] = await backend.dequeue({})
  await evaluateChange(deps, input, async () => ({
    record: vi.fn(),
    reasons: [],
    costNotes: ['provider cost'],
  }))
  await backend.ack(evaluation.jobId, evaluation)
  vi.spyOn(jobDeps, 'jobDeps').mockResolvedValue({
    ...deps,
    author: { name: 'test', email: 'test@example.org' },
    sandbox: new FakeSandbox(),
    harness: () => {
      throw new Error('unexpected agent')
    },
  })
  const runner = createJobRunner(backend, [mergeJob as JobDefinition])
  expect(await runner.tick({ lockSeconds: 0 })).toBe(1)
  expect((await getPool().query('select name from loopzero_jobs')).rows).toEqual([])
  expect((await deps.db.select().from(task))[0].stage).toBe('handoff')
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event.detail).toMatchObject({
    cause: 'agent_configuration',
    reason: expect.stringContaining('lease'),
    comparison: { ok: false, costNotes: ['provider cost'] },
  })
  expect(deps.githubApi.callsTo('openPullRequest')).toEqual([])
})

it.each(['openPullRequest', 'convertToDraft'] as const)(
  'restores the draft and settles the current approval on lease loss during %s',
  async (method) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
    if (method === 'convertToDraft')
      await deps.db.insert(promotionWait).values({
        repository: 'o/repo',
        pullRequestNumber: 50,
        pullRequestUrl: 'https://github.com/o/repo/pull/50',
        sha: 'b'.repeat(40),
        holdUntil: new Date(Date.now() + 60000),
      })
    const controller = new AbortController()
    deps.githubApi.before(method, async () => controller.abort())
    const result = await deliverMerge({ deps, input }, controller.signal)
    expect(result).toMatchObject({ status: 'handoff', reason: expect.stringContaining('lease') })
    const pull = deps.githubApi.repo('o/repo').pulls[0]
    expect(pull).toMatchObject({ draft: true, autoMerge: false })
    expect((await deps.db.select().from(task))[0]).toMatchObject({
      stage: 'handoff',
      pullRequestUrl: pull.url,
    })
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
  },
)

it.each(['off', 'trial', undefined] as const)(
  'revokes a queued automatic pass when the mode becomes %s',
  async (mode) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({
      record: vi.fn(),
      reasons: [],
      costNotes: ['provider cost'],
    }))
    vi.stubEnv('FACTORY_EVALUATION_MODE', mode)
    const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'merge'))
    await mergeTask({ ...deps, evaluationMode: undefined }, input.taskId, input.sha, event.id)
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
    const [handoff] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(handoff.detail).toMatchObject({
      cause: 'agent_configuration',
      reason: expect.stringContaining('mode'),
      comparison: { ok: false, costNotes: ['provider cost'] },
    })
  },
)

it.each([true, false])(
  'checks mode at authorization after a deferral (CI: %s)',
  async (required) => {
    const { deps, input, repo, retry } = await heldMerge(required)
    vi.stubEnv('FACTORY_EVALUATION_MODE', 'auto')
    deps.githubApi.before('requiredChecks', async () => {
      vi.stubEnv('FACTORY_EVALUATION_MODE', 'trial')
    })
    const result = await mergeTask(
      { ...deps, evaluationMode: undefined },
      input.taskId,
      input.sha,
      retry.eventId,
    )
    expect(result.status).toBe('handoff')
    expect(repo.pulls[0]).toMatchObject({ draft: true, autoMerge: false, merged: false })
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
    expect(deps.githubApi.callsTo('enableAutoMerge')).toEqual([])
  },
)

it('does not record an automatic pass if the mode changes during evaluation', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  vi.stubEnv('FACTORY_EVALUATION_MODE', 'auto')
  const record = vi.fn()
  await evaluateChange({ ...deps, evaluationMode: undefined }, input, async () => {
    vi.stubEnv('FACTORY_EVALUATION_MODE', 'off')
    return { reasons: [], costNotes: ['provider cost'], record }
  })
  expect(record).not.toHaveBeenCalled()
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event.detail).toMatchObject({
    cause: 'agent_configuration',
    comparison: { costNotes: ['provider cost'] },
  })
})

it('keeps a refused evaluation pending while GitHub cannot disable auto-merge', async () => {
  const { deps, runner, run, refusal } = await evaluationWorker()
  const pull = deps.githubApi
    .repo('o/repo')
    .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  deps.githubApi.fail('disableAutoMerge', new Error('offline'), { times: 3 })
  await runner.tick()
  await getPool().query('update loopzero_jobs set available_at=now()')
  await runner.tick()
  expect(pull.draft).toBe(true)
  expect((await deps.db.select().from(task))[0].stage).toBe('review')
  await getPool().query('update loopzero_jobs set available_at=now()')
  expect(await runner.tick()).toBe(1)
  expect(pull).toMatchObject({ draft: true, autoMerge: false })
  const [handoff] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(handoff.detail).toMatchObject({
    cause: 'agent_configuration',
    comparison: { costNotes: refusal.costNotes },
  })
  expect(run).toHaveBeenCalledOnce()
})

it('does not record a pass when the mode changes during the final head check', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  vi.stubEnv('FACTORY_EVALUATION_MODE', 'auto')
  deps.githubApi.before('branchHead', async () => {
    vi.stubEnv('FACTORY_EVALUATION_MODE', 'trial')
  })
  const record = vi.fn()
  await evaluateChange({ ...deps, evaluationMode: undefined }, input, async () => ({
    record,
    reasons: [],
    costNotes: ['cost'],
  }))
  expect(record).not.toHaveBeenCalled()
  const [handoff] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(handoff.detail).toMatchObject({
    cause: 'agent_configuration',
    comparison: { costNotes: ['cost'] },
  })
})

it('secures a pull discovered on an unrecorded branch when the evaluated base moves', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  const repo = deps.githubApi.repo('o/repo')
  const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  repo.heads.set('workspace', 'd'.repeat(40))
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  expect(pull).toMatchObject({ draft: true, autoMerge: false })
  expect((await deps.db.select().from(task))[0]).toMatchObject({
    stage: 'review',
    pullRequestUrl: pull.url,
  })
})

it('retains an incomplete automatic evaluation and the reason it cannot pass', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ reasons: [], costNotes: ['cost'] }))
  const [handoff] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(handoff.detail).toMatchObject({
    cause: 'agent_configuration',
    comparison: { ok: false, reasons: ['No complete pass was available'], costNotes: ['cost'] },
  })
  expect(await mergeDetailOf(deps.db, input.taskId)).toBeUndefined()
})

it('holds an existing pull even if opening the evaluation draft fails', async () => {
  const { deps, input } = await queue()
  const pull = deps.githubApi
    .repo('o/repo')
    .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  deps.githubApi.fail('openPullRequest', new Error('offline'))
  await evaluateChange(deps, input, async () => ({ reasons: ['regression'], costNotes: [] }))
  expect(pull).toMatchObject({ draft: true, autoMerge: false })
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event.detail).toMatchObject({
    cause: 'agent_configuration',
    pullRequestUrl: pull.url,
    comparison: { reasons: ['regression'] },
  })
})

it('restores a replacement draft when a revoked approval still names a closed pull', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  const repo = deps.githubApi.repo('o/repo')
  const old = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', state: 'closed' })
  await deps.db.update(task).set({ pullRequestUrl: old.url })
  const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'merge'))
  await mergeTask({ ...deps, evaluationMode: 'off' }, input.taskId, input.sha, event.id)
  expect(pull).toMatchObject({ draft: true, autoMerge: false })
  expect((await deps.db.select().from(task))[0]).toMatchObject({
    stage: 'handoff',
    pullRequestUrl: pull.url,
  })
})

it.each(['off', 'trial', undefined] as const)(
  'the worker honors current mode %s for an automatic approval',
  async (mode) => {
    const { deps, runner, run } = await evaluationWorker()
    vi.stubEnv('FACTORY_EVALUATION_MODE', mode)
    const record = vi.fn()
    run.mockResolvedValue({ reasons: [], costNotes: ['reported'], record })
    await runner.tick()
    expect(run).toHaveBeenCalledTimes(mode === 'off' ? 0 : 1)
    if (mode !== 'off') expect(run.mock.calls[0][5]).toBe(true)
    expect(record).not.toHaveBeenCalled()
    const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      cause: 'agent_configuration',
      comparison: mode === 'off' ? { reasons: ['Evaluation is off'] } : { costNotes: ['reported'] },
    })
    expect(await mergeDetailOf(deps.db, event.taskId)).toBeUndefined()
  },
)

it.each(['missing', 'closed'] as const)(
  'retries unknown discovery with a %s URL until the replacement is secured',
  async (previous) => {
    const { deps, runner, run, refusal } = await evaluationWorker()
    const repo = deps.githubApi.repo('o/repo')
    if (previous === 'closed') {
      const old = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', state: 'closed' })
      await deps.db.update(task).set({ pullRequestUrl: old.url })
    }
    const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
    let offline = true
    const unavailable = async () => {
      if (offline) throw new Error('offline')
    }
    deps.githubApi.before('openPullRequest', unavailable)
    deps.githubApi.before('openPullRequestsBetween', unavailable)
    for (let attempt = 0; attempt < 2; attempt++) {
      await getPool().query('update loopzero_jobs set available_at=now()')
      expect(await runner.tick()).toBe(1)
      expect((await deps.db.select().from(task))[0].stage).toBe('review')
      expect(
        await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff')),
      ).toEqual([])
    }
    offline = false
    await getPool().query('update loopzero_jobs set available_at=now()')
    expect(await runner.tick()).toBe(1)
    expect(pull).toMatchObject({ draft: true, autoMerge: false })
    const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      cause: 'agent_configuration',
      pullRequestUrl: pull.url,
      comparison: {
        costNotes: refusal.costNotes,
        reasons: expect.arrayContaining(['Evaluation timed out']),
      },
    })
    expect(run).toHaveBeenCalledOnce()
  },
)

it.each(['revoked', 'moved'] as const)(
  'protects a known open pull when discovery fails during a %s merge',
  async (change) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({
      record: vi.fn(),
      reasons: [],
      costNotes: ['cost'],
    }))
    const repo = deps.githubApi.repo('o/repo')
    const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
    await deps.db.update(task).set({ pullRequestUrl: pull.url })
    deps.githubApi.fail('openPullRequestsBetween', new Error('offline'))
    if (change === 'moved') repo.heads.set('workspace', 'd'.repeat(40))
    else repo.heads.set('factory/1', 'e'.repeat(40))
    await deliverMerge({ deps, input })
    expect(pull).toMatchObject({ draft: true, autoMerge: false })
    expect((await deps.db.select().from(task))[0].stage).toBe(
      change === 'moved' ? 'review' : 'handoff',
    )
  },
)

it.each(['withdrawn', 'replaced'] as const)(
  'does not enqueue a retry for an approval %s during a failing hold',
  async (change) => {
    const { deps, runner, run } = await evaluationWorker()
    deps.githubApi
      .repo('o/repo')
      .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
    let calls = 0
    deps.githubApi.before('disableAutoMerge', async () => {
      if (++calls === 3) {
        if (change === 'withdrawn')
          await deps.db.transaction((tx) =>
            withdrawTask(tx as never, {
              kind: 'issue_closed',
              repository: 'o/repo',
              issueNumber: 1,
              actorLogin: 'owner',
            }),
          )
        else {
          const [review] = await deps.db.select().from(stageEvent)
          await deps.db
            .insert(stageEvent)
            .values({ taskId: review.taskId, stage: 'review', detail: review.detail })
        }
      }
      throw new Error('offline')
    })
    await runner.tick()
    await getPool().query('update loopzero_jobs set available_at=now()')
    await runner.tick()
    expect(calls).toBe(3)
    expect((await getPool().query('select name from loopzero_jobs')).rows).toEqual([])
    expect((await deps.db.select().from(task))[0].stage).toBe(
      change === 'withdrawn' ? 'cancelled' : 'review',
    )
    expect(run).toHaveBeenCalledOnce()
  },
)

it('retries only the handover when a revoked merge cannot discover the replacement pull', async () => {
  const { deps, input } = await queue()
  const backend = jobBackend()
  const [evaluation] = await backend.dequeue({})
  await evaluateChange(deps, input, async () => ({
    record: vi.fn(),
    reasons: [],
    costNotes: ['cost'],
  }))
  await backend.ack(evaluation.jobId, evaluation)
  const [merge] = await backend.dequeue({})
  const repo = deps.githubApi.repo('o/repo')
  const old = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', state: 'closed' })
  await deps.db.update(task).set({ pullRequestUrl: old.url })
  const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  deps.githubApi.fail('openPullRequestsBetween', new Error('offline'), { times: 1 })
  await mergeTask(
    { ...deps, evaluationMode: 'off' },
    input.taskId,
    input.sha,
    (merge.input as typeof input).eventId,
  )
  await backend.ack(merge.jobId, merge)
  expect((await deps.db.select().from(task))[0].stage).toBe('review')
  const [retry] = await backend.dequeue({})
  const run = vi.fn()
  await evaluateChange(deps, retry.input as typeof input, run)
  expect(run).not.toHaveBeenCalled()
  expect(pull).toMatchObject({ draft: true, autoMerge: false })
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
  expect(event.detail).toMatchObject({
    cause: 'agent_configuration',
    comparison: { ok: false, costNotes: ['cost'] },
    reason: expect.stringContaining('mode'),
  })
})

it('supervises the publication retry while queued and running and removes it on withdrawal', async () => {
  const { deps, runner } = await evaluationWorker()
  deps.githubApi
    .repo('o/repo')
    .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  deps.githubApi.fail('disableAutoMerge', new Error('offline'))
  await runner.tick()
  await getPool().query('update loopzero_jobs set available_at=now()')
  await runner.tick()
  await getPool().query("update stage_event set at=now()-interval '1 day'")
  const stalled = async () =>
    (await detect({ db: deps.db })).found.filter((finding) => finding.subject === 'run')
  expect(await stalled()).toEqual([])
  await getPool().query('update loopzero_jobs set available_at=now()')
  const [retry] = await jobBackend().dequeue({})
  expect(await stalled()).toEqual([])
  await jobBackend().nack(retry.jobId, {
    leaseToken: retry.leaseToken,
    error: 'offline',
    maxAttempts: 2,
    retryAfterSeconds: 30,
  })
  await deps.db.transaction((tx) =>
    withdrawTask(tx as never, {
      kind: 'issue_closed',
      repository: 'o/repo',
      issueNumber: 1,
      actorLogin: 'owner',
    }),
  )
  expect((await getPool().query('select name from loopzero_jobs')).rows).toEqual([])
})

it('still requests a draft when listing and reading a known pull both fail at merge', async () => {
  const { deps, input } = await queue()
  await jobBackend().dequeue({})
  await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
  const pull = deps.githubApi
    .repo('o/repo')
    .pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
  await deps.db.update(task).set({ pullRequestUrl: pull.url })
  deps.githubApi.fail('openPullRequestsBetween', new Error('offline'))
  deps.githubApi.fail('readPullRequest', new Error('offline'))
  const [event] = await deps.db.select().from(stageEvent).where(eq(stageEvent.stage, 'merge'))
  await mergeTask({ ...deps, evaluationMode: 'trial' }, input.taskId, input.sha, event.id)
  expect(pull.draft).toBe(true)
  expect((await deps.db.select().from(task))[0].stage).toBe('review')
})

it('acknowledges a withdrawn approval when its first discovery fallback fails', async () => {
  const { deps, runner } = await evaluationWorker()
  deps.githubApi.fail('openPullRequest', new Error('offline'))
  let discoveries = 0
  deps.githubApi.before('openPullRequestsBetween', async () => {
    if (++discoveries === 2)
      await deps.db.transaction((tx) =>
        withdrawTask(tx as never, {
          kind: 'issue_closed',
          repository: 'o/repo',
          issueNumber: 1,
          actorLogin: 'owner',
        }),
      )
    throw new Error('offline')
  })
  await runner.tick()
  expect((await deps.db.select().from(task))[0].stage).toBe('cancelled')
  expect((await getPool().query('select name from loopzero_jobs')).rows).toEqual([])
})

it.each(['open', 'empty listing'] as const)(
  'restores the recorded pull on a merge failure with %s',
  async (failure) => {
    const { deps, input } = await queue()
    await jobBackend().dequeue({})
    await evaluateChange(deps, input, async () => ({ record: vi.fn(), reasons: [], costNotes: [] }))
    const repo = deps.githubApi.repo('o/repo')
    const pull = repo.pullRequest({ headRef: 'factory/1', baseRef: 'workspace', autoMerge: true })
    await deps.db.update(task).set({ pullRequestUrl: pull.url })
    if (failure === 'open') {
      deps.githubApi.fail('openPullRequest', new Error('offline'))
      deps.githubApi.fail('openPullRequestsBetween', new Error('offline'))
    } else {
      vi.spyOn(deps.githubApi, 'openPullRequestsBetween').mockResolvedValue([])
      repo.heads.set('factory/1', 'e'.repeat(40))
    }
    await deliverMerge({ deps, input })
    expect(pull).toMatchObject({ draft: true, autoMerge: false })
    expect(deps.githubApi.callsTo('mergePullRequest')).toEqual([])
  },
)
