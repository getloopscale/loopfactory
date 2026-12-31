import { eq, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, repository, setting, stageEvent, task } from '../db/schema'
import * as identity from '../factory/build-identity'
import { jobBackend } from '../factory/job-backend'
import { recordDrainSql, recordWorker, workerKey } from '../self-deploy/drain-record'
import { evaluateChange, queueEvaluation } from './evaluate-change'
import type { TrialReceipt } from './check-receipt'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query('truncate loopzero_jobs,stage_event,task,ingress,repository restart identity cascade')
  await getPool().query("delete from setting where key like 'self-deploy:drain:%'")
})
afterAll(() => getStorageManager().dispose())

const sha = 'a'.repeat(40)
const trusted = 'b'.repeat(40)
const pull = () => ({
  url: 'https://github.com/o/r/pull/1',
  number: 1,
  state: 'open' as const,
  merged: false,
  baseRef: 'work',
  headSha: sha,
  draft: true,
  autoMerge: false,
  mergeableState: 'clean',
})
let live = pull()
const quick = { id: 'trusted', quick: true }
const baseline = { commit: 'baseline', results: [{ id: quick.id, passed: true }] }
const labels: string[] = []
const github = {
  token: async () => 'host',
  issue: vi.fn(async () => ({ labels: [...labels] })),
  api: {
    readPullRequest: vi.fn(async () => ({ ...live })),
    disableAutoMerge: vi.fn(async () => {
      live.autoMerge = false
    }),
    convertToDraft: vi.fn(async () => {
      live.draft = true
    }),
    branchHead: vi.fn(async (_repo: string, _token: string, _branch: string): Promise<string | undefined> => trusted),
    defaultBranch: vi.fn(async () => 'default'),
    contains: vi.fn(async (_repo: string, _token: string, _head: string, _build: string) => false),
    readFile: vi.fn(async (_repo: string, _token: string, path: string, _ref: string) =>
      JSON.stringify(path === 'evals/cases.json' ? [quick, { id: 'slow' }] : baseline),
    ),
  },
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(identity, 'buildCommit').mockReturnValue(trusted)
  live = pull()
  labels.length = 0
})
const signal = new AbortController().signal
const draft = {
  sha,
  integration: 'work',
  reason: 'held',
  cause: 'agent_configuration' as const,
  pullRequestUrl: 'https://github.com/o/r/pull/1',
}
async function queue(issueNumber = 1, held: typeof draft & { merge?: unknown } = draft) {
  const db = getDb()
  const [source] = await db
    .insert(ingress)
    .values({
      deliveryId: String(issueNumber),
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'test',
    })
    .returning()
  const [row] = await db
    .insert(task)
    .values({
      ingressId: source.id,
      repository: 'o/r',
      issueNumber,
      issueTitle: 'Held',
      stage: 'review',
      headSha: sha,
    })
    .returning()
  return queueEvaluation(row.id, held as typeof draft, 'Review the draft')
}

it('keeps the second held task queued until the first evaluation finishes', async () => {
  const first = await queue()
  const second = await queue(2)
  const backend = jobBackend()
  const [lease] = await backend.dequeue({})
  expect(lease.input).toEqual(first)
  expect(await backend.dequeue({})).toEqual([])
  await backend.ack(lease.jobId)
  expect((await backend.dequeue({}))[0].input).toEqual(second)
})

function comparisonReceipt(status: 'pass' | 'failure' | 'incomplete'): TrialReceipt {
  const summary = {
    cases: 1,
    passed: status === 'pass' ? 1 : 0,
    passRate: 0,
    meanCostUsd: 0,
    meanDurationMs: 0,
  }
  return {
    mode: 'trial',
    fingerprint: 'fp',
    commit: sha,
    trustedCommit: trusted,
    completedAt: 'now',
    baselineCommit: 'baseline',
    // A pass is what the host's comparison counts as one; no verdict of today's judge attests it.
    results:
      status === 'pass'
        ? []
        : [{ id: quick.id, verdict: { status: 'failed', reason: 'judged', failedTestIds: ['t'] } }],
    comparison: {
      ok: status === 'pass',
      now: summary,
      before: summary,
      regressions: [],
      improvements: [],
      costNotes: [],
      unmeasured: status === 'incomplete' ? ['case'] : [],
      reasons: [],
      pValue: 1,
    },
  }
}

it.each(['pass', 'failure', 'incomplete'] as const)(
  'hands over a %s comparison once without integration',
  async (status) => {
    const input = await queue()
    const receipt = comparisonReceipt(status)
    const run = vi.fn(async () => receipt)
    const db = getDb()
    const notice = await evaluateChange(db, input, signal, false, github, run)
    expect(notice?.comment).toContain('Trial evaluation')
    expect(await evaluateChange(db, input, signal, false, github, run)).toBeUndefined()
    expect(run).toHaveBeenCalledOnce()
    const [row] = await db.select().from(task)
    expect(row).toMatchObject({
      stage: 'handoff',
      mergedSha: null,
      pullRequestUrl: draft.pullRequestUrl,
    })
    const [event] = await db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({ cause: 'agent_configuration', sha, evaluation: receipt })
  },
)

it('settles an expired lease without paying for another run', async () => {
  const input = await queue()
  const run = vi.fn()
  const notice = await evaluateChange(getDb(), input, signal, true, github, run)
  expect(run).not.toHaveBeenCalled()
  expect(notice?.comment).toContain('interrupted')
})

describe('an evaluation the self-deploy stopped (#1870)', () => {
  const invocation = 'c'.repeat(32)
  const evaluations = async () =>
    (
      await getPool().query<{ id: string; input: { taskId: number; eventId: number; sha: string } }>(
        "select id, input from loopzero_jobs where name = 'evaluate-change' order by created_at, id",
      )
    ).rows
  const jobOf = async (eventId: number) => (await evaluations()).find((j) => j.input.eventId === eventId)!.id
  /** What `dequeue` does to the job a worker takes: one more attempt, under a lease. */
  const deliver = (jobId: string) =>
    getPool().query(
      `update loopzero_jobs set attempts = attempts + 1, locked_until = now() + interval '120 seconds' where id = $1`,
      [jobId],
    )
  /** A first delivery that claimed the evaluation in a worker the deploy then drained and killed. */
  async function drained(input: { taskId: number; eventId: number; sha: string }, attemptId: number) {
    const jobId = await jobOf(input.eventId)
    await deliver(jobId)
    await getDb()
      .update(stageEvent)
      .set({ detail: sql`detail || '{"claimed": true}'::jsonb` })
      .where(eq(stageEvent.id, input.eventId))
    await recordWorker(getDb(), jobId, invocation)
    const { record, confirm } = recordDrainSql(attemptId, [invocation])
    await getPool().query(record)
    await getPool().query(confirm(invocation))
    await deliver(jobId)
    return jobId
  }
  const handoffs = () => getDb().select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))

  it('queues the evaluation again when the deploy drained its worker', async () => {
    const input = await queue()
    const jobId = await drained(input, 250)
    const run = vi.fn()
    expect(await evaluateChange(getDb(), input, signal, true, github, run, jobId)).toBeUndefined()
    expect(run).not.toHaveBeenCalled()
    const [row] = await getDb().select().from(task)
    expect(row.stage).toBe('pr')
    expect(await handoffs()).toEqual([])
    const queued = await evaluations()
    expect(queued).toHaveLength(2)
    const again = queued.find((j) => j.input.eventId !== input.eventId)!
    expect(again.input).toMatchObject({ taskId: row.id, sha })
    const [event] = await getDb().select().from(stageEvent).where(eq(stageEvent.id, again.input.eventId))
    expect(event.detail).toMatchObject({ pendingEvaluation: true, deployRetry: 250, draft })
    expect(await getDb().select().from(setting).where(eq(setting.key, `self-deploy:drain:evaluate-change:${row.id}:${jobId}`))).toEqual([])
  })

  it('hands over an interrupted evaluation with no drain record', async () => {
    const input = await queue()
    const jobId = await jobOf(input.eventId)
    await deliver(jobId)
    await deliver(jobId)
    const run = vi.fn()
    const notice = await evaluateChange(getDb(), input, signal, true, github, run, jobId)
    expect(run).not.toHaveBeenCalled()
    expect(notice?.comment).toContain('Evaluation interrupted')
    expect(await handoffs()).toHaveLength(1)
    expect(await evaluations()).toHaveLength(1)
  })

  it('queues the evaluation again on every deploy that drained it (#1875)', async () => {
    const input = await queue()
    const interrupted = vi.fn()
    expect(
      await evaluateChange(getDb(), input, signal, true, github, interrupted, await drained(input, 250)),
    ).toBeUndefined()
    const second = (await evaluations()).find((j) => j.input.eventId !== input.eventId)!.input
    expect(
      await evaluateChange(getDb(), second, signal, true, github, interrupted, await drained(second, 251)),
    ).toBeUndefined()
    expect(interrupted).not.toHaveBeenCalled()
    expect(await handoffs()).toEqual([])
    const queued = await evaluations()
    expect(queued).toHaveLength(3)
    expect(queued.map((j) => j.input.sha)).toEqual([sha, sha, sha])
    const third = queued.find((j) => ![input.eventId, second.eventId].includes(j.input.eventId))!
    const [event] = await getDb().select().from(stageEvent).where(eq(stageEvent.id, third.input.eventId))
    expect(event.detail).toMatchObject({ pendingEvaluation: true, deployRetry: 251 })

    const receipt = comparisonReceipt('failure')
    const run = vi.fn(async () => receipt)
    await deliver(third.id)
    const notice = await evaluateChange(getDb(), third.input, signal, false, github, run, third.id)
    expect(run).toHaveBeenCalledOnce()
    expect(notice?.comment).toContain('Trial evaluation')
    const [row] = await getDb().select().from(task)
    expect(row.stage).toBe('handoff')
    const results = await handoffs()
    expect(results).toHaveLength(1)
    expect(results[0].detail).toMatchObject({ sha, evaluation: receipt })
  })

  it('records its worker while the evaluation runs and forgets it after', async () => {
    const input = await queue()
    const jobId = await jobOf(input.eventId)
    await deliver(jobId)
    vi.stubEnv('INVOCATION_ID', invocation)
    try {
      let during: unknown[] = []
      const run = vi.fn(async () => {
        during = await getDb().select().from(setting).where(eq(setting.key, workerKey(jobId)))
        return { error: 'stopped here' }
      })
      await evaluateChange(getDb(), input, signal, false, github, run, jobId)
      expect(run).toHaveBeenCalled()
      expect(during).toMatchObject([{ value: invocation }])
      expect(await getDb().select().from(setting).where(eq(setting.key, workerKey(jobId)))).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

it('ignores a superseded approval of the same SHA and cancellation during evaluation', async () => {
  const input = await queue()
  const next = await queueEvaluation(input.taskId, draft, 'new')
  const db = getDb()
  const run = vi.fn(async () => {
    await db.update(task).set({ stage: 'cancelled' }).where(eq(task.id, input.taskId))
    return { error: 'stopped' }
  })
  expect(await evaluateChange(db, input, signal, false, github, run)).toBeUndefined()
  expect(run).not.toHaveBeenCalled()
  expect(await evaluateChange(db, next, signal, false, github, run)).toBeUndefined()
  expect(run).toHaveBeenCalledOnce()
  expect((await db.select().from(task))[0].stage).toBe('cancelled')
})

it('takes only quick cases and the baseline from the verified integration revision, independent of local files', async () => {
  const input = await queue()
  const run = vi.fn(async () => ({ error: 'test' }))
  await evaluateChange(getDb(), input, signal, false, github, run)
  expect(github.api.branchHead).toHaveBeenCalledWith('o/r', 'host', 'work')
  for (const path of ['evals/cases.json', 'evals/baseline.json'])
    expect(github.api.readFile).toHaveBeenCalledWith('o/r', 'host', path, trusted)
  expect(run).toHaveBeenCalledWith(
    'o/r',
    input,
    signal,
    { trustedCommit: trusted, quick: [quick], baseline },
    expect.any(Function),
  )
})

it.each([null, 'c'.repeat(40)])(
  'refuses an unknown or different worker revision %s before spending',
  async (commit) => {
    // A build with no commit, or one neither the integration nor the release branch holds: "Unverified integration build".
    vi.spyOn(identity, 'buildCommit').mockReturnValue(commit)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const run = vi.fn(async () => ({ error: 'wrong revision' }))
    const notice = await evaluateChange(getDb(), await queue(), signal, false, github, run)
    expect(run).not.toHaveBeenCalled()
    expect(github.api.readFile).not.toHaveBeenCalled()
    if (commit) expect(github.api.branchHead).toHaveBeenCalledWith('o/r', 'host', 'default')
    expect(notice?.comment).toContain('Evaluation unavailable: Unverified integration build')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Unverified integration build'))
    warn.mockRestore()
  },
)

it('runs the trial with the inputs read at a worker build the integration branch holds', async () => {
  const release = 'c'.repeat(40)
  vi.spyOn(identity, 'buildCommit').mockReturnValue(release)
  github.api.contains.mockResolvedValueOnce(true)
  const input = await queue()
  const run = vi.fn(async () => ({ error: 'test' }))
  await evaluateChange(getDb(), input, signal, false, github, run)
  expect(github.api.contains).toHaveBeenCalledWith('o/r', 'host', trusted, release)
  for (const path of ['evals/cases.json', 'evals/baseline.json'])
    expect(github.api.readFile).toHaveBeenCalledWith('o/r', 'host', path, release)
  expect(run).toHaveBeenCalledWith(
    'o/r',
    input,
    signal,
    { trustedCommit: release, quick: [quick], baseline },
    expect.any(Function),
  )
})

it.each([null, 'stable'])(
  'runs the trial with the inputs read at a release merge commit the integration branch does not hold (release branch %s)',
  async (saved) => {
    // A release tag is a merge commit on the release branch, which the integration branch never holds.
    if (saved) await getDb().insert(repository).values({ fullName: 'O/R', releaseBranch: saved })
    const release = 'c'.repeat(40)
    const releaseHead = 'd'.repeat(40)
    const branch = saved ?? 'default'
    vi.spyOn(identity, 'buildCommit').mockReturnValue(release)
    github.api.branchHead.mockImplementation(async (_r, _t, name) =>
      name === branch ? releaseHead : trusted,
    )
    github.api.contains.mockImplementation(async (_r, _t, head, build) => head === releaseHead && build === release)
    try {
      const input = await queue()
      const run = vi.fn(async () => ({ error: 'test' }))
      await evaluateChange(getDb(), input, signal, false, github, run)
      expect(github.api.contains).toHaveBeenCalledWith('o/r', 'host', trusted, release)
      expect(github.api.contains).toHaveBeenCalledWith('o/r', 'host', releaseHead, release)
      expect(github.api.defaultBranch).toHaveBeenCalledTimes(saved ? 0 : 1)
      for (const path of ['evals/cases.json', 'evals/baseline.json'])
        expect(github.api.readFile).toHaveBeenCalledWith('o/r', 'host', path, release)
      expect(run).toHaveBeenCalledWith(
        'o/r',
        input,
        signal,
        { trustedCommit: release, quick: [quick], baseline },
        expect.any(Function),
      )
    } finally {
      github.api.branchHead.mockImplementation(async () => trusted)
      github.api.contains.mockImplementation(async () => false)
    }
  },
)

it.each(['queued', 'running'])(
  'discards a comparison for a pull that moved while %s',
  async (when) => {
    const input = await queue()
    if (when === 'queued') live.headSha = 'd'.repeat(40)
    const run = vi.fn(async () => {
      live.headSha = 'd'.repeat(40)
      return comparisonReceipt('pass')
    })
    const notice = await evaluateChange(getDb(), input, signal, false, github, run)
    expect(run).toHaveBeenCalledTimes(when === 'queued' ? 0 : 1)
    expect(notice?.comment).toContain('changed')
    const [event] = await getDb().select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      cause: 'agent_configuration',
      evaluation: { error: expect.stringContaining('changed') },
    })
    expect(event.detail).not.toHaveProperty('evaluation.comparison')
    expect(notice?.comment).not.toContain('Trial evaluation')
  },
)

it('restores draft protection before spending and before handing over', async () => {
  const unhold = () => {
    live.autoMerge = true
    live.draft = false
  }
  unhold()
  const run = vi.fn(async () => {
    expect(live).toMatchObject({ draft: true, autoMerge: false })
    unhold()
    return { error: 'test' }
  })
  await evaluateChange(getDb(), await queue(), signal, false, github, run)
  expect(github.api.disableAutoMerge).toHaveBeenCalledTimes(2)
  expect(github.api.convertToDraft).toHaveBeenCalledTimes(2)
  expect(live).toMatchObject({ draft: true, autoMerge: false })
})

it('claims an approval once across simultaneous deliveries', async () => {
  const input = await queue()
  const duplicate = vi.fn(async () => ({ error: 'duplicate' }))
  let second: Awaited<ReturnType<typeof evaluateChange>>
  const run = vi.fn(async () => {
    second = await evaluateChange(getDb(), input, signal, false, github, duplicate)
    return { error: 'test' }
  })
  const first = await evaluateChange(getDb(), input, signal, false, github, run)
  expect(first).toBeDefined()
  expect(second).toBeUndefined()
  expect(run).toHaveBeenCalledOnce()
  expect(duplicate).not.toHaveBeenCalled()
})

it('does not spend if the task is cancelled while validating the draft', async () => {
  const input = await queue()
  github.api.readPullRequest.mockImplementationOnce(async () => {
    await getDb().update(task).set({ stage: 'cancelled' })
    return live
  })
  const run = vi.fn(async () => ({ error: 'test' }))
  expect(await evaluateChange(getDb(), input, signal, false, github, run)).toBeUndefined()
  expect(run).not.toHaveBeenCalled()
})

it('does not announce a handover if GitHub never restores draft protection', async () => {
  const input = await queue()
  github.api.convertToDraft.mockImplementationOnce(async () => {})
  const run = vi.fn(async () => {
    live.draft = false
    return { error: 'test' }
  })
  expect(await evaluateChange(getDb(), input, signal, false, github, run)).toBeUndefined()
  expect((await getDb().select().from(task))[0].stage).toBe('failed')
})

it('refuses a quick selection missing from the pinned baseline', async () => {
  github.api.readFile
    .mockResolvedValueOnce(JSON.stringify([quick]))
    .mockResolvedValueOnce(JSON.stringify({ ...baseline, results: [] }))
  const run = vi.fn(async () => ({ error: 'test' }))
  const notice = await evaluateChange(getDb(), await queue(), signal, false, github, run)
  expect(run).not.toHaveBeenCalled()
  expect(notice?.comment).toContain('unavailable')
})

const merge = {
  branch: 'factory/1',
  sha,
  attempts: 1,
  costUsd: 1,
  agentSummary: 'done',
  reviewer: 'claude',
  title: 'Held',
  issueTitle: 'Held',
  pullRequestBody: 'body',
}
const jobs = async (name: string) =>
  (await getPool().query('select input from loopzero_jobs where name = $1', [name])).rows

describe('in auto (#1482)', () => {
  beforeEach(() => {
    vi.stubEnv('FACTORY_EVALUATION_MODE', 'auto')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('integrates a passing evaluation in auto through merge-task', async () => {
    const input = await queue(1, { ...draft, merge })
    const receipt = comparisonReceipt('pass')
    receipt.comparison.costNotes = ['cost could not be compared for trusted']
    const db = getDb()
    const notice = await evaluateChange(db, input, signal, false, github, async () => receipt)
    expect(notice).toEqual({
      repository: 'o/r',
      issueNumber: 1,
      comment: expect.stringContaining('cost could not be compared for trusted'),
    })
    expect(notice?.comment).toContain('measured 1 cases with 1 passing')
    const [row] = await db.select().from(task)
    expect(row.stage).toBe('merge')
    const [event] = await db.select().from(stageEvent).where(eq(stageEvent.stage, 'merge'))
    expect(event.detail).toMatchObject({ ...merge, sha, evaluation: receipt })
    expect(await db.select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))).toEqual([])
    expect(await jobs('merge-task')).toEqual([{ input: { taskId: row.id, sha } }])
  })

  it('integrates a passing evaluation of a worker build behind the integration head, not queuing it again', async () => {
    const release = 'c'.repeat(40)
    vi.spyOn(identity, 'buildCommit').mockReturnValue(release)
    github.api.contains.mockResolvedValueOnce(true)
    const input = await queue(1, { ...draft, merge })
    const receipt = { ...comparisonReceipt('pass'), trustedCommit: release }
    await evaluateChange(getDb(), input, signal, false, github, async () => receipt)
    expect((await getDb().select().from(task))[0].stage).toBe('merge')
    expect(await jobs('evaluate-change')).toHaveLength(1)
  })

  it('hands over a passing evaluation in trial with the comparison', async () => {
    vi.stubEnv('FACTORY_EVALUATION_MODE', 'trial')
    const input = await queue(1, { ...draft, merge })
    const receipt = comparisonReceipt('pass')
    const notice = await evaluateChange(getDb(), input, signal, false, github, async () => receipt)
    expect(notice?.comment).toContain('Trial evaluation')
    expect((await getDb().select().from(task))[0].stage).toBe('handoff')
    const [event] = await getDb().select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({ evaluation: receipt })
    expect(await jobs('merge-task')).toEqual([])
  })

  it('hands over a refused comparison in auto with it in the detail', async () => {
    const input = await queue(1, { ...draft, merge })
    const receipt = comparisonReceipt('failure')
    receipt.comparison.reasons = ['the pass rate fell from 100% to 0%']
    const notice = await evaluateChange(getDb(), input, signal, false, github, async () => receipt)
    expect(notice?.comment).toContain('the pass rate fell')
    expect((await getDb().select().from(task))[0].stage).toBe('handoff')
    const [event] = await getDb().select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      cause: 'agent_configuration',
      evaluation: { comparison: { ok: false } },
    })
    expect(await jobs('merge-task')).toEqual([])
  })

  it('hands over an evaluation in auto whose every case failed, though the comparison refuses nothing', async () => {
    const input = await queue(1, { ...draft, merge })
    const receipt = comparisonReceipt('failure')
    receipt.comparison.ok = true
    const notice = await evaluateChange(getDb(), input, signal, false, github, async () => receipt)
    expect(notice?.comment).toContain('measured 1 cases with 0 passing')
    expect((await getDb().select().from(task))[0].stage).toBe('handoff')
    expect(await jobs('merge-task')).toEqual([])
  })

  it('hands over an evaluation in auto that leaves out a case judged unverified', async () => {
    const input = await queue(1, { ...draft, merge })
    const receipt = comparisonReceipt('pass')
    receipt.results.push({
      id: 'other',
      verdict: { status: 'unverified', reason: 'Could not apply the delivery' },
    })
    const notice = await evaluateChange(getDb(), input, signal, false, github, async () => receipt)
    expect(notice?.issueNumber).toBe(1)
    expect((await getDb().select().from(task))[0].stage).toBe('handoff')
    expect(await jobs('merge-task')).toEqual([])
  })

  it('hands over a change to the security prompt with planted cases counted apart, saying why (#1949)', async () => {
    const configuration = ['src/server/agents/prompts/security.ts']
    const input = await queue(1, { ...draft, merge, configuration } as typeof draft)
    const receipt = {
      ...comparisonReceipt('pass'),
      apart: [{ id: 'playground#9001', reason: 'No reference merge for this case' }],
    }
    const notice = await evaluateChange(getDb(), input, signal, false, github, async () => receipt)
    expect(notice?.comment).toContain('Handed to a person: playground#9001 were counted apart')
    expect((await getDb().select().from(task))[0].stage).toBe('handoff')
    const [event] = await getDb().select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))
    expect(event.detail).toMatchObject({
      evaluation: { apart: receipt.apart, error: expect.stringContaining('reviewing role') },
    })
    expect(await jobs('merge-task')).toEqual([])
  })

  it('integrates a change to the builder prompt with planted cases counted apart, naming them (#1949)', async () => {
    const configuration = ['src/server/factory/builder-prompt.ts']
    const input = await queue(1, { ...draft, merge, configuration } as typeof draft)
    const receipt = {
      ...comparisonReceipt('pass'),
      apart: [{ id: 'playground#9001', reason: 'No reference merge for this case' }],
    }
    const notice = await evaluateChange(getDb(), input, signal, false, github, async () => receipt)
    expect(notice?.comment).toContain('1 counted apart, which the judge cannot measure: playground#9001')
    expect((await getDb().select().from(task))[0].stage).toBe('merge')
  })

  it('hands over a passing evaluation in auto once the issue asks for approval', async () => {
    const input = await queue(1, { ...draft, merge })
    const run = vi.fn(async () => {
      labels.push('needs-approval')
      return comparisonReceipt('pass')
    })
    const notice = await evaluateChange(getDb(), input, signal, false, github, run)
    expect(notice?.comment).toContain('owner approval')
    expect((await getDb().select().from(task))[0].stage).toBe('handoff')
    expect(await jobs('merge-task')).toEqual([])
  })

  it('hands over a passing receipt for another commit in auto', async () => {
    const input = await queue(1, { ...draft, merge })
    const receipt = { ...comparisonReceipt('pass'), commit: 'f'.repeat(40) }
    await evaluateChange(getDb(), input, signal, false, github, async () => receipt)
    expect((await getDb().select().from(task))[0].stage).toBe('handoff')
    expect(await jobs('merge-task')).toEqual([])
  })

  it('queues a stale evaluation again when the integration head moved', async () => {
    const input = await queue(1, { ...draft, merge })
    const run = vi.fn(async () => {
      github.api.branchHead.mockResolvedValue('e'.repeat(40))
      return comparisonReceipt('pass')
    })
    try {
      expect(await evaluateChange(getDb(), input, signal, false, github, run)).toBeUndefined()
    } finally {
      github.api.branchHead.mockResolvedValue(trusted)
    }
    const [row] = await getDb().select().from(task)
    expect(row.stage).toBe('pr')
    expect(await getDb().select().from(stageEvent).where(eq(stageEvent.stage, 'handoff'))).toEqual(
      [],
    )
    expect(await jobs('merge-task')).toEqual([])
    const queued = await jobs('evaluate-change')
    expect(queued).toHaveLength(2)
    expect(queued.map((j) => j.input.eventId)).toContain(input.eventId)
    const [again] = queued.filter((j) => j.input.eventId !== input.eventId)
    expect(again.input).toMatchObject({ taskId: row.id, sha })
    const { rows } = await getPool().query(
      "select concurrency_key from loopzero_jobs where name = 'evaluate-change'",
    )
    expect(rows.map((r) => r.concurrency_key)).toEqual(['held-configuration', 'held-configuration'])
  })
})
