import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, stageEvent, task } from '../db/schema'
import * as identity from '../factory/build-identity'
import { jobBackend } from '../factory/job-backend'
import { evaluateChange, queueEvaluation } from './evaluate-change'
import type { TrialReceipt } from './check-receipt'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query('truncate loopzero_jobs,stage_event,task,ingress restart identity cascade')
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
const github = {
  token: async () => 'host',
  api: {
    readPullRequest: vi.fn(async () => ({ ...live })),
    disableAutoMerge: vi.fn(async () => {
      live.autoMerge = false
    }),
    convertToDraft: vi.fn(async () => {
      live.draft = true
    }),
    branchHead: vi.fn(async () => trusted),
    readFile: vi.fn(async (_repo: string, _token: string, path: string, _ref: string) =>
      JSON.stringify(path === 'evals/cases.json' ? [quick, { id: 'slow' }] : baseline),
    ),
  },
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(identity, 'buildCommit').mockReturnValue(trusted)
  live = pull()
})
const signal = new AbortController().signal
const draft = {
  sha,
  integration: 'work',
  reason: 'held',
  cause: 'agent_configuration' as const,
  pullRequestUrl: 'https://github.com/o/r/pull/1',
}
async function queue(issueNumber = 1) {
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
  return queueEvaluation(row.id, draft, 'Review the draft')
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
    completedAt: 'now',
    baselineCommit: 'baseline',
    results: [],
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
    vi.spyOn(identity, 'buildCommit').mockReturnValue(commit)
    const run = vi.fn(async () => ({ error: 'wrong revision' }))
    const notice = await evaluateChange(getDb(), await queue(), signal, false, github, run)
    expect(run).not.toHaveBeenCalled()
    expect(notice?.comment).toContain('unavailable')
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
