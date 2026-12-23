import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl, type Database } from '../db'
import { storageFromUrl } from '../db/config'
import { decision, delivery, finding, ingress, review, stageEvent, task } from '../db/schema'
import type { GithubApp } from '../github/app'
import type { FailedRun } from '../github/promotion-api'
import {
  APP_MERGER,
  FakeGithub,
  githubAnswered,
  PERSON_MERGER,
  type FakePullRequest,
} from '../../test/fake-github'
import type { CheckReport } from '../github/pulls'
import { resolveFinding, sendBackConflictAutomatically, type ActionDeps } from '../panel/actions'

import {
  acceptHandoffMerge,
  adoptMergedHandoffs,
  baseHoldOf,
  nextBaseHold,
  pollAwaitingIntegrations,
  type AwaitCiDeps,
} from './await-ci'
import type { EvidenceApi } from './check-evidence'
import { CI_SILENCE_MS, fixedBaseNote } from './ci-wait'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

const VERIFIED = 'abc1234def'
const PR_URL = 'https://github.com/paulo/app/pull/12'
const NOW = new Date('2026-11-11T12:00:00Z')

/** GitHub as the wait for the repository's checks sees it: one pull request, waiting for `CI`. */
let api = new FakeGithub()
const repo = () => api.repo('paulo/app')

/** The failed check runs of the verified commit, with their logs and annotations, scripted per test. */
const gh = {
  failedRuns: [] as FailedRun[],
  logs: {} as Record<number, string>,
  annotations: {} as Record<number, string[]>,
  jobs: {} as Record<
    number,
    {
      runId: number
      attempt: number
      failedStep?: string
      ranSteps?: number
      failedPosition?: number
    }
  >,
  logFails: false,
}
const sentBack: { taskId: number; note: string }[] = []
const startedOver: number[] = []
/** The runs the real panel action queued, as the integration pass asked for them. */
const queuedRuns: { taskId: number; feedback?: string; mergeBase?: boolean }[] = []
const actionDeps = (): ActionDeps => ({
  db: getDb(),
  github: {
    installationToken: async () => ({ token: 't', expiresAt: new Date() }),
  } as unknown as GithubApp,
  get api() {
    return api
  },
  enqueueResume: async () => {},
  deleteSnapshot: async () => {},
  inTransaction: (work) =>
    getDb().transaction((tx) => work(tx as never, async (input) => void queuedRuns.push(input))),
})
const mergedBase: { taskId: number; note: string }[] = []

/** Sets how the task's pull request stands on GitHub. */
const pull = (over: Partial<FakePullRequest> = {}) =>
  repo().pullRequest({
    number: 12,
    url: PR_URL,
    headRef: 'factory/7',
    baseRef: 'workspace',
    headSha: VERIFIED,
    autoMerge: true,
    mergeableState: 'blocked',
    ...over,
  })
/** Sets what the checks on the verified commit report: these and nothing else. */
const reports = (...list: CheckReport[]) => {
  repo().clearChecks(VERIFIED)
  for (const report of list) repo().report(VERIFIED, report)
}
const autoMergeOff = () => api.answered('disableAutoMerge').map(([number]) => number)
const branchMerges = () => api.callsTo('mergeBranch').map(([base, head]) => ({ base, head }))
const releases = () => api.callsTo('createRelease').map(([release]) => release)
const comments = () => api.answered('commentOnIssue').map(([issue, body]) => ({ issue, body }))

beforeEach(async () => {
  await getPool().query(
    'truncate table finding, publication, watch, delivery, decision, question, review, evidence, stage_event, task, ingress, repository restart identity cascade',
  )
  api = new FakeGithub()
  repo().prepare().required.set('workspace', ['CI'])
  // The head of the integration branch passes the checks the tests require unless a test says otherwise, so
  // a check that fails on the pull request is the change's.
  for (const name of ['CI', 'Lint', 'CodeQL']) repo().report('b'.repeat(40), { name })
  pull()
  reports({ name: 'CI', state: 'pending', detail: '', url: 'u' })
  Object.assign(gh, { failedRuns: [], logs: {}, annotations: {}, jobs: {}, logFails: false })
  sentBack.length = 0
  startedOver.length = 0
  mergedBase.length = 0
  queuedRuns.length = 0
})

const checks: EvidenceApi = {
  failedChecks: async (_repo, _token, sha) => (sha === VERIFIED ? gh.failedRuns : []),
  jobLog: async (_repo, _token, jobId) => {
    if (gh.logFails) throw new Error(`GitHub answered 410 reading the log of job ${jobId}`)
    return gh.logs[jobId] ?? ''
  },
  annotations: async (_repo, _token, checkRunId) => gh.annotations[checkRunId] ?? [],
  // What GitHub says of a job: its run, and which of the steps that ran is the one that failed.
  jobAttempt: async (_repo, _token, jobId) => {
    const job = gh.jobs[jobId]
    if (!job) throw new Error(`GitHub answered 404 reading job ${jobId}`)
    return job
  },
}

const deps = (over: Partial<AwaitCiDeps> = {}): AwaitCiDeps => ({
  db: getDb(),
  github: {
    installationToken: async () => ({ token: 't', expiresAt: new Date() }),
  } as unknown as GithubApp,
  get api() {
    return api
  },
  checks,
  releaseMode: undefined,
  now: () => NOW,
  sendBack: async (taskId, note) => {
    sentBack.push({ taskId, note })
    await getDb()
      .update(task)
      .set({ stage: 'intake', awaitingCiSha: null })
      .where(eq(task.id, taskId))
  },
  sendBackConflict: async (taskId) => {
    startedOver.push(taskId)
  },
  mergeBase: async (taskId, note) => {
    mergedBase.push({ taskId, note })
  },
  ...over,
})

let seeded = 0
/** A task the factory finished and whose pull request waits for the repository's checks since `at`. */
async function waitingTask(
  options: {
    at?: Date
    automaticRuns?: number
    awaiting?: string | null
    stage?: string
    issueNumber?: number
    repository?: string
    held?: boolean
  } = {},
) {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `d-${++seeded}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: options.repository ?? 'paulo/app',
      issueNumber: options.issueNumber ?? 7,
      integrationHeld: options.held ?? false,
      issueTitle: 'Add truncate',
      stage: (options.stage ?? 'done') as never,
      headSha: VERIFIED,
      pullRequestUrl: PR_URL,
      awaitingCiSha: options.awaiting === undefined ? VERIFIED : options.awaiting,
      costUsd: 0.42,
    })
    .returning({ id: task.id })
  for (let n = 0; n < (options.automaticRuns ?? 0); n++) {
    await db.insert(stageEvent).values({
      taskId: t.id,
      stage: 'intake',
      detail: { decision: 'request_changes', automatic: true },
    })
  }
  await db.insert(review).values({
    taskId: t.id,
    round: 1,
    sha: VERIFIED,
    reviewer: 'fake-reviewer',
    verdict: 'approve',
    summary: 'fine',
    findings: [],
  })
  await db.insert(stageEvent).values({
    taskId: t.id,
    stage: 'done',
    at: options.at ?? new Date(NOW.getTime() - 60_000),
    detail: {
      sha: VERIFIED,
      pullRequestUrl: PR_URL,
      attempts: 2,
      agentSummary: 'added truncate',
      awaitingChecks: ['CI'],
    },
  })
  return t.id
}

/**
 * The database, but the `nth` update of a stage event fails, as a dropped connection or a restart in the middle
 * of a completion would leave it.
 */
const failingEventUpdate = (nth: number): Database => {
  const db = getDb()
  let updates = 0
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'update') {
        return (table: Parameters<Database['update']>[0]) => {
          if (table === stageEvent && ++updates === nth) throw new Error('connection lost')
          return target.update(table)
        }
      }
      const value = Reflect.get(target, prop, receiver) as unknown
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value
    },
  })
}

const row = async (id: number) => (await getDb().select().from(task).where(eq(task.id, id)))[0]
const events = (id: number) =>
  getDb().select().from(stageEvent).where(eq(stageEvent.taskId, id)).orderBy(stageEvent.id)

describe('pollAwaitingIntegrations', () => {
  it('waits while the required checks run, and changes nothing', async () => {
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ waiting: 1, errors: [] })

    expect(await row(id)).toMatchObject({ stage: 'done', awaitingCiSha: VERIFIED, mergedSha: null })
    expect(autoMergeOff()).toEqual([])
  })

  it('finishes the integration GitHub merged: develop advances and the pre-release is made there', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0001' })
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ merged: [id] })

    expect(await row(id)).toMatchObject({
      stage: 'done',
      mergedSha: 'merge0001',
      awaitingCiSha: null,
    })
    expect(api.callsTo('deleteBranch').map(([branch]) => branch)).toEqual(['factory/7'])
    expect(branchMerges()).toEqual([{ base: 'develop', head: 'merge0001' }])
    expect(releases()).toMatchObject([{ sha: 'develop0001', prerelease: true }])
    expect(releases()[0].body).toContain('added truncate')
    expect(await getDb().select().from(delivery)).toMatchObject([
      { taskId: id, kind: 'prerelease', sha: 'develop0001' },
    ])
    const done = (await events(id)).at(-1)!
    expect(done).toMatchObject({ stage: 'done' })
    expect(done.detail).toMatchObject({
      sha: VERIFIED,
      pullRequestUrl: PR_URL,
      integratedBy: 'auto-merge',
      mergedSha: 'merge0001',
      developSha: 'develop0001',
      preRelease: expect.stringMatching(/^pre\/7-/),
    })
  })

  it('records what an agent would release, in trial mode, once the merge is integrated', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0001' })
    const id = await waitingTask()

    await pollAwaitingIntegrations(deps({ releaseMode: 'trial' }))

    expect(await getDb().select().from(decision)).toMatchObject([
      {
        taskId: id,
        kind: 'would_release',
        sha: VERIFIED,
        note: expect.stringMatching(/^agent:fake-reviewer/),
      },
    ])
  })

  it('finishes a merge once, when a second pass sees it again', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0001' })
    const id = await waitingTask()

    await pollAwaitingIntegrations(deps())
    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ merged: [], waiting: 0 })

    expect(branchMerges()).toHaveLength(1)
    expect((await events(id)).filter((e) => e.stage === 'done')).toHaveLength(2)
  })

  const BASE = 'b'.repeat(40)
  const failure = (name: string, url = 'https://ci/1') =>
    ({ name, state: 'failure', detail: 'red', url }) as const
  const success = (name: string) => ({ name, state: 'success', detail: '', url: 'u' }) as const
  /** Sets what the checks on the head of the integration branch report: these and nothing else. */
  const baseIs = (...list: CheckReport[]) => {
    repo().clearChecks(BASE)
    for (const report of list) repo().report(BASE, report)
  }
  const blameOf = async (id: number) =>
    ((await events(id)).filter((e) => e.stage === 'done').at(-1)?.detail as { baseBlame?: unknown })
      .baseBlame

  it('waits, and sends nothing back, while the integration branch has no run of the failed check yet', async () => {
    reports(failure('CI'))
    baseIs()
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ sentBack: [] })

    expect(sentBack).toEqual([])
    expect(autoMergeOff()).toEqual([])
    expect((await getDb().select().from(task).where(eq(task.id, id)))[0].stage).toBe('done')
  })

  it('waits, and sends nothing back, when the failed check also fails on the integration branch', async () => {
    reports(failure('CI'))
    baseIs(failure('CI', 'https://ci/0'))
    const id = await waitingTask()

    const result = await pollAwaitingIntegrations(deps())

    expect(result).toMatchObject({ sentBack: [], waiting: 1, waitingOnBase: [id] })
    expect(sentBack).toEqual([])
    expect(autoMergeOff()).toEqual([])
    expect((await row(id)).awaitingCiSha).toBe(VERIFIED)
  })

  it('reads the head of the integration branch and its required checks once a pass, however many tasks wait on it', async () => {
    reports(failure('CI'))
    baseIs(failure('CI'))
    const ids = [
      await waitingTask({ issueNumber: 7 }),
      await waitingTask({ issueNumber: 8 }),
      await waitingTask({ issueNumber: 9 }),
    ]

    const result = await pollAwaitingIntegrations(deps())

    expect(result).toMatchObject({ waiting: 3, waitingOnBase: ids, errors: [] })
    expect(api.callsTo('branchHead').filter(([branch]) => branch === 'workspace')).toHaveLength(1)
    expect(api.callsTo('requiredChecks')).toHaveLength(1)
  })

  const holdOf = async (id: number) =>
    ((await events(id)).filter((e) => e.stage === 'done').at(-1)?.detail as { baseHold?: unknown })
      .baseHold

  it('keeps the hold of a red integration branch while it lasts, and clears it when no check is red', async () => {
    reports(failure('CI'))
    baseIs(failure('CI', 'https://ci/0'))
    const id = await waitingTask()
    await pollAwaitingIntegrations(deps())
    const hold = (await holdOf(id)) as { sha: string; checks: string[]; since: string }
    expect(hold).toMatchObject({ sha: VERIFIED, checks: ['CI'] })

    await pollAwaitingIntegrations(deps())
    expect(await holdOf(id)).toEqual(hold)

    baseIs(success('CI'))
    await pollAwaitingIntegrations(deps())
    expect(await holdOf(id)).toBeUndefined()
    // The blame stays: it is what lets the task merge the base once it passes.
    expect(await blameOf(id)).toEqual({ sha: VERIFIED, checks: ['CI'] })
  })

  it('remembers on the done event which checks it blamed on the base, for the verified commit', async () => {
    reports(failure('CI'))
    baseIs(failure('CI', 'https://ci/0'))
    const id = await waitingTask()

    await pollAwaitingIntegrations(deps())

    expect(await blameOf(id)).toEqual({ sha: VERIFIED, checks: ['CI'] })
  })

  it('runs the task to merge the base, with no agent sent back, once the base passes the check', async () => {
    reports(failure('CI'))
    baseIs(failure('CI', 'https://ci/0'))
    const id = await waitingTask()
    await pollAwaitingIntegrations(deps())
    baseIs(success('CI'))

    const result = await pollAwaitingIntegrations(deps())

    expect(result).toMatchObject({ baseFixed: [id], sentBack: [] })
    expect(sentBack).toEqual([])
    expect(mergedBase).toEqual([{ taskId: id, note: fixedBaseNote('workspace', ['CI']) }])
    expect(autoMergeOff()).toEqual([12])
  })

  it('keeps every check blamed on the base while the task waits, and merges only once all pass', async () => {
    repo().required.set('workspace', ['CI', 'Lint'])
    reports(failure('CI'), { name: 'Lint', state: 'pending', detail: '', url: 'u' })
    baseIs(failure('CI', 'https://ci/0'), success('Lint'))
    const id = await waitingTask()
    await pollAwaitingIntegrations(deps())
    reports(failure('CI'), failure('Lint'))
    baseIs(failure('CI', 'https://ci/0'), failure('Lint', 'https://ci/0'))
    await pollAwaitingIntegrations(deps())
    expect(await blameOf(id)).toEqual({ sha: VERIFIED, checks: ['CI', 'Lint'] })

    baseIs(success('CI'), failure('Lint', 'https://ci/0'))
    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ waitingOnBase: [id] })
    expect(mergedBase).toEqual([])

    baseIs(success('CI'), success('Lint'))
    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ baseFixed: [id] })
    expect(mergedBase).toEqual([{ taskId: id, note: fixedBaseNote('workspace', ['CI', 'Lint']) }])
  })

  it('does not take a blame stored for another commit as this one', async () => {
    reports(failure('CI'))
    baseIs(success('CI'))
    const id = await waitingTask()
    const [done] = (await events(id)).filter((e) => e.stage === 'done')
    await getDb()
      .update(stageEvent)
      .set({ detail: { ...(done!.detail as object), baseBlame: { sha: 'old', checks: ['CI'] } } })
      .where(eq(stageEvent.id, done!.id))

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ sentBack: [id], baseFixed: [] })
  })

  it('records a failed read of the base and looks again, without blaming the task', async () => {
    reports(failure('CI'))
    const id = await waitingTask()
    api.fail('branchHead', githubAnswered(502, 'reading the head of workspace'), {
      when: (branch) => branch === 'workspace',
    })

    const result = await pollAwaitingIntegrations(deps())

    expect(result).toMatchObject({ sentBack: [], toPerson: [] })
    expect(result.errors).toEqual([expect.stringContaining(`task ${id}:`)])
    expect(sentBack).toEqual([])
  })

  it('finishes a merged integration though the base cannot be read', async () => {
    reports(failure('CI'))
    pull({ merged: true, state: 'closed', mergeCommitSha: 'merge0001' })
    const id = await waitingTask()
    api.fail('branchHead', githubAnswered(502, 'reading the head of workspace'), {
      when: (branch) => branch === 'workspace',
    })

    const result = await pollAwaitingIntegrations(deps())

    expect(result).toMatchObject({ merged: [id], errors: [] })
  })

  it('sends the work back when the check passes on the integration branch', async () => {
    reports(failure('CI'))
    baseIs(success('CI'))
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ sentBack: [id] })
  })

  it('turns auto-merge off and sends the work back with each failed check', async () => {
    reports({ name: 'CI', state: 'failure', detail: 'foo.test.ts failed', url: 'https://ci/1' })
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ sentBack: [id] })

    expect(autoMergeOff()).toEqual([12])
    expect(sentBack).toEqual([{ taskId: id, note: expect.stringContaining('- CI: https://ci/1') }])
    expect(sentBack[0].note).toContain('foo.test.ts failed')
  })

  it('puts the error lines of a failed Actions job in the note, read with the repository token', async () => {
    const link = 'https://github.com/paulo/app/actions/runs/431/job/1308'
    reports({ name: 'CI', state: 'failure', detail: '', url: link })
    gh.failedRuns = [{ id: 1308, name: 'CI', url: link, summary: '', actions: true }]
    gh.logs = {
      1308: [
        '2026-11-12T10:00:00.0000000Z > npm run docs:coverage',
        '2026-11-12T10:00:01.0000000Z [doc-coverage] FAIL 99.7% is below the 100% floor',
        '2026-11-12T10:00:02.0000000Z ##[error]Process completed with exit code 1.',
      ].join('\n'),
    }
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ sentBack: [id] })

    expect(sentBack[0].note).toContain(`- CI: ${link}`)
    expect(sentBack[0].note).toContain(
      'CI:\n~~~~text\n[doc-coverage] FAIL 99.7% is below the 100% floor\n~~~~',
    )
  })

  it('puts the error of the job a required aggregate check depends on in the note', async () => {
    const ci = 'https://github.com/getloopscale/loopzero/actions/runs/500/job/1'
    const types = 'https://github.com/getloopscale/loopzero/actions/runs/500/job/2'
    repo().required.set('workspace', ['CI'])
    reports(
      { name: 'CI', state: 'failure', detail: '', url: ci },
      { name: 'Type tests', state: 'failure', detail: '', url: types },
    )
    gh.failedRuns = [
      { id: 1, name: 'CI', url: ci, summary: '', actions: true },
      { id: 2, name: 'Type tests', url: types, summary: '', actions: true },
    ]
    gh.logs = {
      1: '2026-11-12T22:00:01.0000000Z ##[error]at least one dependency did not succeed',
      2: [
        '2026-11-12T21:58:01.0000000Z AssertionError: expected 1 to be 2',
        '2026-11-12T21:58:02.0000000Z ##[error]Process completed with exit code 1.',
      ].join('\n'),
    }
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({
      sentBack: [id],
      unreadEvidence: [],
    })

    const { note } = sentBack[0]
    expect(note).toContain(`- CI: ${ci}\n- Type tests: ${types} (not a required check`)
    expect(note).toContain('Type tests:\n~~~~text\nAssertionError: expected 1 to be 2\n~~~~')
  })

  it('puts the annotations and summary of a failed check that is not an Actions job in the note', async () => {
    repo().required.set('workspace', ['CodeQL'])
    reports({ name: 'CodeQL', state: 'failure', detail: '', url: 'https://cq/1' })
    gh.failedRuns = [
      { id: 77, name: 'CodeQL', url: 'https://cq/1', summary: '1 new alert', actions: false },
    ]
    gh.annotations = { 77: ['src/a.ts:3 Sink: tainted input'] }
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ sentBack: [id] })

    expect(sentBack[0].note).toContain('- CodeQL: https://cq/1')
    expect(sentBack[0].note).toContain(
      'CodeQL:\n~~~~text\nsrc/a.ts:3 Sink: tainted input\n1 new alert\n~~~~',
    )
  })

  it('puts the error line and the step of a sibling job of the same run in the note of a gate job', async () => {
    const run = 'https://github.com/paulo/app/actions/runs/431'
    reports({ name: 'CI', state: 'failure', detail: '', url: `${run}/job/1` })
    gh.failedRuns = [
      { id: 1, name: 'CI', url: `${run}/job/1`, summary: '', actions: true },
      { id: 2, name: 'validate', url: `${run}/job/2`, summary: '', actions: true },
      {
        id: 3,
        name: 'other',
        url: 'https://github.com/paulo/app/actions/runs/999/job/3',
        summary: '',
        actions: true,
      },
    ]
    gh.logs = {
      1: '2026-11-12T10:00:02.0000000Z ##[error]at least one dependency did not succeed',
      2: [
        '2026-11-12T10:00:00.0000000Z ##[group]Run pnpm quality',
        '2026-11-12T10:00:00.0000000Z shell: /usr/bin/bash -e {0}',
        '2026-11-12T10:00:00.0000000Z ##[endgroup]',
        'error types-dont-import-runtime: packages/sdk/src/types/agent.ts → packages/sdk/src/builtin-tools.ts',
        'ERROR: "quality:depcruise" exited with 1.',
        '2026-11-12T10:00:02.0000000Z ##[error]Process completed with exit code 1.',
      ].join('\n'),
      3: 'ERROR: "unrelated" exited with 1.',
    }
    // The job ran one step, named in the workflow, and that step is the one that failed.
    gh.jobs = {
      2: { runId: 431, attempt: 1, failedStep: 'Validate', ranSteps: 1, failedPosition: 0 },
    }
    const id = await waitingTask()

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ sentBack: [id] })

    const { note } = sentBack[0]
    expect(note).toContain('Step that exited: Validate (ran: pnpm quality)')
    expect(note).toContain('error types-dont-import-runtime: packages/sdk/src/types/agent.ts')
    expect(note).not.toContain('unrelated')
  })

  it('sends the work back with the link when the evidence cannot be read, and logs why', async () => {
    reports({ name: 'CI', state: 'failure', detail: '', url: 'https://ci/1' })
    gh.failedRuns = [{ id: 5, name: 'CI', url: 'https://ci/1', summary: '', actions: true }]
    gh.logFails = true
    const id = await waitingTask()

    const result = await pollAwaitingIntegrations(deps())

    expect(result).toMatchObject({
      sentBack: [id],
      errors: [],
      unreadEvidence: [`task ${id}: CI: GitHub answered 410 reading the log of job 5`],
    })
    expect(sentBack[0].note).toContain(
      '- CI: https://ci/1 (the factory could not read its log or annotations)',
    )
  })

  it('hands to a person the checks that still fail after the automatic runs, and says so on the issue', async () => {
    reports({ name: 'CI', state: 'failure', detail: '', url: 'https://ci/1' })
    const id = await waitingTask({ automaticRuns: 3 })

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ toPerson: [id] })

    expect(sentBack).toEqual([])
    expect(autoMergeOff()).toEqual([12])
    expect(await row(id)).toMatchObject({ stage: 'handoff', awaitingCiSha: null })
    const handoff = (await events(id)).at(-1)!
    expect(handoff).toMatchObject({ stage: 'handoff' })
    expect(handoff.detail).toMatchObject({
      reason: expect.stringMatching(/still fail after 3 automatic runs: CI/),
      pullRequestUrl: PR_URL,
      sha: VERIFIED,
      cause: 'ci_red',
    })
    expect(comments()).toEqual([
      {
        issue: 7,
        body: expect.stringMatching(/still fail after 3 automatic runs: CI[\s\S]*pull\/12/),
      },
    ])
  })

  it('stops auto-merge and hands to a person a pull request someone pushed to', async () => {
    pull({ headSha: 'pushed1234' })
    const id = await waitingTask()

    await pollAwaitingIntegrations(deps())

    expect(autoMergeOff()).toEqual([12])
    expect(await row(id)).toMatchObject({ stage: 'handoff', awaitingCiSha: null, mergedSha: null })
  })

  it('leaves auto-merge alone on a pull request a person closed', async () => {
    pull({ state: 'closed' })
    repo().heads.set('factory/7', VERIFIED)
    const id = await waitingTask()

    await pollAwaitingIntegrations(deps())

    expect(autoMergeOff()).toEqual([])
    expect(await row(id)).toMatchObject({ stage: 'handoff' })
  })

  it('starts over, plain, a task whose branch was deleted and whose pull request closed with it', async () => {
    pull({ state: 'closed' })
    const id = await waitingTask()

    expect(
      await pollAwaitingIntegrations(
        deps({
          sendBackConflict: (taskId, base) =>
            sendBackConflictAutomatically(actionDeps(), taskId, base),
        }),
      ),
    ).toMatchObject({ startedOver: [id], toPerson: [], errors: [] })

    expect(autoMergeOff()).toEqual([])
    expect(queuedRuns).toHaveLength(1)
    expect(queuedRuns[0].feedback).toBeUndefined()
    expect(await row(id)).toMatchObject({ stage: 'intake' })
  })

  it('hands to a person a closed pull request with its branch gone once the automatic runs are spent', async () => {
    pull({ state: 'closed' })
    const id = await waitingTask({ automaticRuns: 3 })

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ toPerson: [id] })
    expect(queuedRuns).toEqual([])
  })

  it('sends back on its branch a pull request that conflicts with its base, with auto-merge off first', async () => {
    pull({ mergeableState: 'dirty' })
    repo().heads.set('factory/7', VERIFIED)
    const id = await waitingTask()

    expect(
      await pollAwaitingIntegrations(
        deps({
          sendBackConflict: (taskId, base) =>
            sendBackConflictAutomatically(actionDeps(), taskId, base),
        }),
      ),
    ).toMatchObject({ conflictSentBack: [id], errors: [] })

    // The run merges the base into the open pull request: the merge it pushes must not go through unverified.
    expect(autoMergeOff()).toEqual([12])
    expect(api.callsTo('deleteBranch')).toEqual([])
    expect(await row(id)).toMatchObject({ stage: 'intake' })
    expect(queuedRuns).toHaveLength(1)
    expect(queuedRuns[0].taskId).toBe(id)
    // Merge-only (#227): the merge agent resolves the conflict and no builder session starts.
    expect(queuedRuns[0].feedback).toBeUndefined()
    expect(queuedRuns[0].mergeBase).toBe(true)
    const events = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, id))
    expect(events.at(-1)?.detail).toMatchObject({
      decision: 'request_changes',
      automatic: true,
      mergeBase: true,
    })
  })

  it('starts over from the base, plain, when the branch of a conflicting pull request is gone', async () => {
    pull({ mergeableState: 'dirty' })
    const id = await waitingTask()

    await pollAwaitingIntegrations(
      deps({
        sendBackConflict: (taskId, base) =>
          sendBackConflictAutomatically(actionDeps(), taskId, base),
      }),
    )

    expect(queuedRuns).toHaveLength(1)
    expect(queuedRuns[0].feedback).toBeUndefined()
    expect(await row(id)).toMatchObject({ stage: 'intake' })
  })

  it('hands to a person a conflict once the automatic runs are spent', async () => {
    pull({ mergeableState: 'dirty' })
    const id = await waitingTask({ automaticRuns: 3 })

    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ toPerson: [id] })

    expect(startedOver).toEqual([])
    expect(await row(id)).toMatchObject({ stage: 'handoff' })
  })

  it('tells a person about a required check that never reports', async () => {
    reports()
    const id = await waitingTask({ at: new Date(NOW.getTime() - CI_SILENCE_MS - 60_000) })

    await pollAwaitingIntegrations(deps())

    expect(await row(id)).toMatchObject({ stage: 'handoff' })
    expect(comments()[0].body).toMatch(/CI never reported/)
  })

  it('looks only at tasks that wait for the repository checks', async () => {
    await waitingTask({ awaiting: null })
    await waitingTask({ stage: 'intake', issueNumber: 8 })

    expect(await pollAwaitingIntegrations(deps())).toEqual({
      merged: [],
      sentBack: [],
      startedOver: [],
      conflictSentBack: [],
      toPerson: [],
      waiting: 0,
      waitingOnBase: [],
      baseFixed: [],
      resumed: [],
      errors: [],
      unreadEvidence: [],
    })
  })

  it('completes on the next pass an integration whose completion failed after the claim (#803)', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0001' })
    const id = await waitingTask()

    const failed = await pollAwaitingIntegrations(deps({ db: failingEventUpdate(1) }))

    expect(failed.errors).toEqual([
      expect.stringMatching(new RegExp(`^task ${id}: connection lost`)),
    ])
    expect(await row(id)).toMatchObject({ mergedSha: 'merge0001', awaitingCiSha: null })
    // Claimed with its event: the merge is on record, its completion pending.
    expect((await events(id)).at(-1)!.detail).toMatchObject({
      mergedSha: 'merge0001',
      integratedBy: 'auto-merge',
      pendingCompletion: { attempts: 2, agentSummary: 'added truncate' },
    })

    expect(await pollAwaitingIntegrations(deps({ releaseMode: 'trial' }))).toMatchObject({
      resumed: [id],
      errors: [],
    })

    const done = (await events(id)).filter((e) => e.stage === 'done')
    expect(done).toHaveLength(2)
    expect(done.at(-1)!.detail).toMatchObject({
      sha: VERIFIED,
      integratedBy: 'auto-merge',
      mergedSha: 'merge0001',
      preRelease: expect.stringMatching(/^pre\/7-/),
    })
    expect(done.at(-1)!.detail).not.toHaveProperty('pendingCompletion')
    expect(releases()[0].body).toContain('added truncate')
    expect(await getDb().select().from(decision)).toMatchObject([
      { taskId: id, kind: 'would_release' },
    ])
    // Completed: a later pass does nothing more.
    expect(await pollAwaitingIntegrations(deps())).toMatchObject({ resumed: [], merged: [] })
    expect(releases()).toHaveLength(1)
  })

  it('resumes after the pre-release on the commit it advanced to, with the same tag', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0001' })
    const id = await waitingTask()

    // The second update records the pre-release: it is made, and its record is lost.
    await pollAwaitingIntegrations(deps({ db: failingEventUpdate(2) }))
    await pollAwaitingIntegrations(deps())

    expect(branchMerges()).toEqual([{ base: 'develop', head: 'merge0001' }])
    expect(releases()).toHaveLength(2)
    expect(releases()[1]).toMatchObject({ tag: releases()[0].tag, sha: releases()[0].sha })
    expect(await getDb().select().from(delivery)).toHaveLength(1)
    expect((await events(id)).at(-1)!.detail).toMatchObject({
      developSha: 'develop0001',
      preRelease: releases()[0].tag,
    })
  })

  it('records what stopped one task and goes on with the others', async () => {
    api.fail('readPullRequest', githubAnswered(502, 'reading paulo/app#12'))
    const id = await waitingTask()

    const result = await pollAwaitingIntegrations(deps())

    expect(result.errors).toEqual([expect.stringMatching(new RegExp(`^task ${id}: .*502`))])
    expect(await row(id)).toMatchObject({ stage: 'done', awaitingCiSha: VERIFIED })
  })
})

describe('a held integration of the factory repository', () => {
  const OWN = 'getloopscale/loopfactory'

  it('is not merged when the CI check stopped being required during the hold', async () => {
    api.repo(OWN).prepare()
    api.repo(OWN).pullRequest({
      number: 12,
      url: 'https://github.com/getloopscale/loopfactory/pull/12',
      headRef: 'factory/7',
      baseRef: 'workspace',
      headSha: VERIFIED,
      mergeableState: 'clean',
    })
    const id = await waitingTask({ repository: OWN, held: true })
    await getDb()
      .update(task)
      .set({ pullRequestUrl: 'https://github.com/getloopscale/loopfactory/pull/12' })
      .where(eq(task.id, id))

    const result = await pollAwaitingIntegrations(deps())

    expect(result.errors.length).toBeGreaterThan(0)
    expect(api.callsTo('mergePullRequest')).toEqual([])
    expect(await row(id)).toMatchObject({ mergedSha: null, awaitingCiSha: VERIFIED })
  })
})

describe('adoptMergedHandoffs', () => {
  /** A task the factory handed over with its draft pull request, as it holds work for the owner (#139). */
  async function handedOver(issueNumber = 7) {
    const id = await waitingTask({ stage: 'handoff', awaiting: null, issueNumber })
    await getDb()
      .insert(stageEvent)
      .values({
        taskId: id,
        stage: 'handoff',
        detail: {
          sha: VERIFIED,
          cause: 'agent_configuration',
          attempts: 1,
          agentSummary: 'held work',
        },
      })
    return id
  }

  it("integrates the handoff whose pull request a person merged, as after the factory's own merge", async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0002', autoMerge: false })
    const id = await handedOver()

    expect(await adoptMergedHandoffs(deps({ releaseMode: 'trial' }))).toEqual({
      adopted: [id],
      errors: [],
    })

    expect(await row(id)).toMatchObject({ stage: 'done', mergedSha: 'merge0002' })
    expect(branchMerges()).toEqual([{ base: 'develop', head: 'merge0002' }])
    expect(releases()).toMatchObject([{ sha: 'develop0001', prerelease: true }])
    expect((await events(id)).at(-1)!.detail).toMatchObject({
      integratedBy: 'person',
      mergedSha: 'merge0002',
    })
    // The release is the train's or a person's: nothing is released, or recorded as released, here.
    expect(await getDb().select().from(decision)).toEqual([])
  })

  it('completes on the next pass an adoption whose completion failed, and releases nothing (#803)', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0002', autoMerge: false })
    const id = await handedOver()

    const failed = await adoptMergedHandoffs(deps({ db: failingEventUpdate(1) }))
    expect(failed.errors).toEqual([
      expect.stringMatching(new RegExp(`^task ${id}: connection lost`)),
    ])
    expect(await row(id)).toMatchObject({ stage: 'done', mergedSha: 'merge0002' })

    expect(await pollAwaitingIntegrations(deps({ releaseMode: 'trial' }))).toMatchObject({
      resumed: [id],
    })

    expect((await events(id)).at(-1)!.detail).toMatchObject({
      integratedBy: 'person',
      mergedSha: 'merge0002',
      preRelease: expect.stringMatching(/^pre\/7-/),
    })
    expect(releases()[0].body).toContain('held work')
    expect(await getDb().select().from(decision)).toEqual([])
  })

  it('records who merged it (#1073)', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0002', autoMerge: false })
    const id = await handedOver()

    await adoptMergedHandoffs({ ...deps({ releaseMode: 'trial' }), botUserId: APP_MERGER.id })

    expect((await events(id)).at(-1)!.detail).toMatchObject({
      integratedBy: 'person',
      mergedBy: PERSON_MERGER,
    })
    expect(await getDb().select().from(finding)).toEqual([])
  })

  it("does not take the App's own merge of held work for a person's, and opens a finding instead (#1073)", async () => {
    // Auto-merge an earlier pass turned on outlived the handoff, and GitHub merged the new head as the App.
    pull({
      state: 'closed',
      merged: true,
      mergeCommitSha: 'merge0002',
      autoMerge: false,
      mergedBy: APP_MERGER,
    })
    const id = await handedOver()
    const pass = () =>
      adoptMergedHandoffs({ ...deps({ releaseMode: 'trial' }), botUserId: APP_MERGER.id })

    expect(await pass()).toEqual({ adopted: [], errors: [] })

    expect(await row(id)).toMatchObject({ stage: 'handoff', mergedSha: null })
    expect(branchMerges()).toEqual([])
    expect(releases()).toEqual([])
    const [found] = await getDb().select().from(finding)
    expect(found).toMatchObject({
      key: `stalled:handoff_merge:${id}`,
      kind: 'stalled',
      subject: 'handoff_merge',
      taskId: id,
      ref: PR_URL,
      resolvedAt: null,
    })
    expect(found.detail).toContain("the factory's own App (loopscalefactory[bot]) merged it")

    // A second pass sees the same merge: still one finding, still open, and still nothing adopted.
    expect(await pass()).toEqual({ adopted: [], errors: [] })
    expect(await getDb().select().from(finding)).toMatchObject([{ id: found.id, resolvedAt: null }])
  })

  describe("the owner accepting the App's merge from its finding (#1081)", () => {
    const appMerged = () =>
      pull({
        state: 'closed',
        merged: true,
        mergeCommitSha: 'merge0002',
        autoMerge: false,
        mergedBy: APP_MERGER,
      })
    /** A handoff the App merged, and the finding the pass opened for it. */
    async function flagged() {
      appMerged()
      const id = await handedOver()
      await adoptMergedHandoffs({ ...deps({ releaseMode: 'trial' }), botUserId: APP_MERGER.id })
      const [found] = await getDb().select().from(finding)
      return { id, found }
    }

    it("integrates the task from that merge, as a person's merge, and clears the finding", async () => {
      const { id, found } = await flagged()

      expect(await resolveFinding(actionDeps(), found.id, 'accept_merge')).toEqual({
        findingId: found.id,
      })

      expect(await row(id)).toMatchObject({ stage: 'done', mergedSha: 'merge0002' })
      expect(branchMerges()).toEqual([{ base: 'develop', head: 'merge0002' }])
      expect(releases()).toMatchObject([{ sha: 'develop0001', prerelease: true }])
      expect((await events(id)).at(-1)!.detail).toMatchObject({
        integratedBy: 'person',
        acceptedBy: 'owner',
        mergedBy: APP_MERGER,
        mergedSha: 'merge0002',
      })
      expect(await getDb().select().from(finding)).toMatchObject([
        { id: found.id, resolvedAt: expect.any(Date) },
      ])
      // The release is the train's or a person's, as after a person's merge.
      expect(await getDb().select().from(decision)).toEqual([])
      // A second pass sees the task integrated and adopts nothing more.
      expect(await adoptMergedHandoffs(deps())).toEqual({ adopted: [], errors: [] })
      expect(branchMerges()).toHaveLength(1)
    })

    it('refuses a pull request that is not merged, and leaves the finding open', async () => {
      const { id, found } = await flagged()
      pull({ state: 'closed', merged: false, autoMerge: false })

      await expect(resolveFinding(actionDeps(), found.id, 'accept_merge')).rejects.toThrow(
        /not merged/,
      )

      expect(await row(id)).toMatchObject({ stage: 'handoff', mergedSha: null })
      expect(await getDb().select().from(finding)).toMatchObject([
        { id: found.id, resolvedAt: null },
      ])
    })

    it('refuses a task that is no longer handed over and was never integrated', async () => {
      const { id } = await flagged()
      await getDb().update(task).set({ stage: 'failed' }).where(eq(task.id, id))

      expect(await acceptHandoffMerge(deps(), id)).toMatchObject({ kind: 'refused' })
      expect(branchMerges()).toEqual([])
    })

    it('is already done for a task integrated since, and integrates nothing twice', async () => {
      const { id } = await flagged()
      expect(await acceptHandoffMerge(deps(), id)).toEqual({ kind: 'integrated' })

      expect(await acceptHandoffMerge(deps(), id)).toEqual({ kind: 'already' })
      expect(branchMerges()).toHaveLength(1)
    })

    it('leaves a completion that failed after the claim to the next pass', async () => {
      const { id } = await flagged()

      expect(await acceptHandoffMerge(deps({ db: failingEventUpdate(1) }), id)).toMatchObject({
        kind: 'pending',
        error: expect.stringContaining('connection lost'),
      })
      expect(await row(id)).toMatchObject({ stage: 'done', mergedSha: 'merge0002' })

      expect(await pollAwaitingIntegrations(deps({ releaseMode: 'trial' }))).toMatchObject({
        resumed: [id],
      })
      expect((await events(id)).at(-1)!.detail).toMatchObject({
        acceptedBy: 'owner',
        preRelease: expect.stringMatching(/^pre\/7-/),
      })
    })
  })

  it('opens the finding for a bot merger when the App id is not known', async () => {
    pull({
      state: 'closed',
      merged: true,
      mergeCommitSha: 'merge0002',
      autoMerge: false,
      mergedBy: APP_MERGER,
    })
    const bot = await handedOver()

    await adoptMergedHandoffs({ ...deps(), botUserId: undefined })

    expect(await row(bot)).toMatchObject({ stage: 'handoff' })
    expect(await getDb().select().from(finding)).toMatchObject([
      { taskId: bot, detail: expect.stringContaining('(Bot, id 4242) merged it') },
    ])
  })

  it('adopts a merge once, when a second pass sees it again', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0002', autoMerge: false })
    await handedOver()

    await adoptMergedHandoffs(deps())

    expect(await adoptMergedHandoffs(deps())).toEqual({ adopted: [], errors: [] })
    expect(branchMerges()).toHaveLength(1)
  })

  it('leaves a handoff whose pull request is open, or closed without a merge', async () => {
    pull({ draft: true, autoMerge: false })
    const open = await handedOver()

    expect(await adoptMergedHandoffs(deps())).toEqual({ adopted: [], errors: [] })
    pull({ state: 'closed', merged: false, autoMerge: false })
    expect(await adoptMergedHandoffs(deps())).toEqual({ adopted: [], errors: [] })

    expect(await row(open)).toMatchObject({ stage: 'handoff', mergedSha: null })
    expect(branchMerges()).toEqual([])
  })

  it('looks only at handed-over tasks', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0002', autoMerge: false })
    const failed = await waitingTask({ stage: 'failed', awaiting: null })

    expect(await adoptMergedHandoffs(deps())).toEqual({ adopted: [], errors: [] })
    expect(await row(failed)).toMatchObject({ stage: 'failed', mergedSha: null })
  })

  it('records what stopped one task and goes on with the others', async () => {
    pull({ state: 'closed', merged: true, mergeCommitSha: 'merge0002', autoMerge: false })
    const broken = await handedOver()
    await getDb()
      .update(task)
      .set({ pullRequestUrl: 'not a pull request' })
      .where(eq(task.id, broken))
    const id = await handedOver(8)

    const result = await adoptMergedHandoffs(deps())

    expect(result.adopted).toEqual([id])
    expect(result.errors).toEqual([expect.stringMatching(new RegExp(`^task ${broken}: `))])
  })
})

describe('the hold of a red integration branch', () => {
  const now = new Date('2026-11-17T12:00:00Z')

  it('reads only the hold of the commit asked for', () => {
    const detail = { baseHold: { sha: 'a', checks: ['lint'], since: '2026-11-17T10:00:00Z' } }
    expect(baseHoldOf(detail, 'a')).toEqual(detail.baseHold)
    expect(baseHoldOf(detail, 'b')).toBeNull()
    expect(baseHoldOf(detail, null)).toBeNull()
    expect(
      baseHoldOf({ baseHold: { sha: 'a', checks: [], since: detail.baseHold.since } }, 'a'),
    ).toBeNull()
    expect(
      baseHoldOf({ baseHold: { sha: 'a', checks: ['x'], since: 'not a date' } }, 'a'),
    ).toBeNull()
    expect(baseHoldOf(null, 'a')).toBeNull()
  })

  it('starts when a check is red and keeps its start while the base stays red, whichever checks are', () => {
    const first = nextBaseHold(null, 'a', ['test', 'lint'], now)
    expect(first).toEqual({ sha: 'a', checks: ['lint', 'test'], since: now.toISOString() })
    const later = new Date('2026-11-17T15:00:00Z')
    expect(nextBaseHold(first, 'a', ['lint', 'test'], later)).toEqual(first)
    // Another check going red on a base that never went green is the same red: the clock goes on (#282).
    expect(nextBaseHold(first, 'a', ['build'], later)).toEqual({
      sha: 'a',
      checks: ['build'],
      since: now.toISOString(),
    })
  })

  it('ends when no check is red', () => {
    const hold = nextBaseHold(null, 'a', ['lint'], now)
    expect(nextBaseHold(hold, 'a', undefined, now)).toBeNull()
    expect(nextBaseHold(hold, 'a', [], now)).toBeNull()
  })
})

it.each(['moved', 'retargeted', 'pending', 'green'])(
  'rechecks the evaluated base after a hold (%s)',
  async (change) => {
    const id = await waitingTask({ held: true })
    await getDb()
      .update(stageEvent)
      .set({
        detail: {
          sha: VERIFIED,
          branch: 'factory/7',
          evaluatedBase: { branch: 'workspace', sha: 'b'.repeat(40) },
        },
      })
      .where(eq(stageEvent.taskId, id))
    pull({ autoMerge: false, baseRef: change === 'retargeted' ? 'other' : 'workspace' })
    if (change === 'moved') repo().heads.set('workspace', 'c'.repeat(40))
    const locks: boolean[] = []
    api.before('mergePullRequest', async () => {
      const probe = await getPool().query(
        "select pg_try_advisory_xact_lock(hashtext('integration:paulo/app')) as free",
      )
      locks.push(!probe.rows[0].free)
    })
    if (change !== 'pending') reports({ name: 'CI', state: 'success', detail: '', url: 'u' })
    const result = await pollAwaitingIntegrations(deps())
    expect(result.errors).toEqual([])
    expect(api.callsTo('enableAutoMerge')).toEqual([])
    expect(api.callsTo('mergePullRequest')).toHaveLength(change === 'green' ? 1 : 0)
    expect(locks).toEqual(change === 'green' ? [true] : [])
    if (change === 'moved' || change === 'retargeted') expect(result.toPerson).toEqual([id])
  },
)

it('does not reuse the base another task read earlier in the CI pass to authorize a merge', async () => {
  await waitingTask({ issueNumber: 8, awaiting: 'earlier' })
  await getDb().update(task).set({ pullRequestUrl: 'https://github.com/paulo/app/pull/13' })
  repo().pullRequest({
    number: 13,
    headRef: 'factory/8',
    baseRef: 'workspace',
    headSha: 'earlier',
    autoMerge: true,
    mergeableState: 'blocked',
  })
  repo().report('earlier', { name: 'CI', state: 'failure' })
  const id = await waitingTask()
  await getDb()
    .update(stageEvent)
    .set({
      detail: {
        sha: VERIFIED,
        branch: 'factory/7',
        evaluatedBase: { branch: 'workspace', sha: 'b'.repeat(40) },
      },
    })
    .where(eq(stageEvent.taskId, id))
  pull({ autoMerge: false })
  reports({ name: 'CI', state: 'success', detail: '', url: 'u' })
  api.before('findPullRequest', () => {
    repo().heads.set('workspace', 'c'.repeat(40))
  })
  const result = await pollAwaitingIntegrations(deps())
  expect(result.errors).toEqual([])
  expect(api.callsTo('mergePullRequest')).toEqual([])
  expect(result.toPerson).toEqual([id])
})

it.each(['replacement', 'red'])(
  'keeps the evaluated CI decision on its own approval (%s)',
  async (change) => {
    const id = await waitingTask()
    const detail = {
      sha: VERIFIED,
      branch: 'factory/7',
      evaluatedBase: { branch: 'workspace', sha: 'b'.repeat(40) },
    }
    await getDb().update(stageEvent).set({ detail }).where(eq(stageEvent.taskId, id))
    pull({ autoMerge: false })
    reports({ name: 'CI', state: change === 'red' ? 'failure' : 'success', detail: '', url: 'u' })
    if (change === 'replacement')
      api.before('checkReports', async () => {
        await getDb()
          .insert(stageEvent)
          .values({
            taskId: id,
            stage: 'done',
            detail: { ...detail, evaluatedBase: { branch: 'workspace', sha: 'c'.repeat(40) } },
          })
      })
    const result = await pollAwaitingIntegrations(deps())
    expect(result.errors).toEqual([])
    expect(api.callsTo('mergePullRequest')).toEqual([])
    expect(api.callsTo('disableAutoMerge')).toEqual([])
    if (change === 'red') expect(result.sentBack).toEqual([id])
    else expect((await row(id)).awaitingCiSha).toBe(VERIFIED)
  },
)
