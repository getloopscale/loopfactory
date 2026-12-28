import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { readReleaseFacts, type ReleaseFactsDeps } from '../coordinator/release-facts'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { evidence, ingress, repository, review, stageEvent, task } from '../db/schema'
import type { GithubApp } from '../github/app'
import { FakeGithub } from '../../test/fake-github'

import { pollAwaitingIntegrations, type AwaitCiDeps } from './await-ci'
import type { EvidenceApi } from './check-evidence'
import { KEEPS_THE_MERGE, release, ReleaseRefused } from './deliver'
import { mergeTask, type MergeDetail } from './merge-task'
import { adoptPromotions } from './promotion-merge'
import type { RunTaskDeps } from './run-types'

/**
 * A repository whose owner keeps the merge (`delivery: 'pull_request'`, #1550), as getloopscale/loop-runtime: the
 * factory opens the pull request, marks it ready and stops; whoever merges it integrates the task.
 */
beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

const REPO = 'getloopscale/loop-runtime'
const VERIFIED = 'abc1234def'
const NOW = new Date('2026-12-25T12:00:00Z')

let api = new FakeGithub()
const repo = () => api.repo(REPO)
const github = {
  installationToken: async () => ({ token: 't', expiresAt: new Date() }),
} as unknown as GithubApp
const sentBack: { taskId: number; note: string }[] = []

/** Every call that merges, turns auto-merge on or off, moves a branch or tags: none is allowed here. */
const MERGING_CALLS = [
  'mergePullRequest',
  'enableAutoMerge',
  'disableAutoMerge',
  'mergeBranch',
  'createBranch',
  'deleteBranch',
  'createRelease',
] as const
const nothingMerged = (allowed: readonly string[] = []) => {
  for (const method of MERGING_CALLS) {
    if (!allowed.includes(method)) expect(api.callsTo(method), method).toEqual([])
  }
}

const checks: EvidenceApi = {
  failedChecks: async () => [],
  jobLog: async () => '',
  annotations: async () => [],
  jobAttempt: async () => {
    throw new Error('GitHub answered 404 reading the job')
  },
}

const ciDeps = (): AwaitCiDeps => ({
  db: getDb(),
  github,
  get api() {
    return api
  },
  checks,
  releaseMode: 'auto',
  now: () => NOW,
  sendBack: async (taskId, note) => {
    sentBack.push({ taskId, note })
    await getDb()
      .update(task)
      .set({ stage: 'intake', awaitingCiSha: null })
      .where(eq(task.id, taskId))
  },
  sendBackConflict: async () => {},
  mergeBase: async () => {},
})

const runDeps = () => ({ db: getDb(), github, githubApi: api }) as unknown as RunTaskDeps

beforeEach(async () => {
  await getPool().query(
    'truncate table finding, publication, watch, delivery, decision, question, review, evidence, stage_event, task, ingress, repository restart identity cascade',
  )
  api = new FakeGithub()
  repo().prepare().required.set('develop', ['CI gate'])
  // The head of develop passes the check, so a failure on the pull request is the change's.
  repo().report('c'.repeat(40), { name: 'CI gate' })
  sentBack.length = 0
  await getDb().insert(repository).values({
    fullName: REPO,
    enabled: true,
    baseBranch: 'develop',
    releaseMode: 'auto',
    delivery: 'pull_request',
  })
})

/** A task whose work the review approved, waiting in `merge` for its job. */
async function approvedTask(): Promise<number> {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `d-${Math.random()}`,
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
      repository: REPO,
      issueNumber: 7,
      issueTitle: 'Add truncate',
      stage: 'merge',
      headSha: VERIFIED,
      costUsd: 0.42,
    })
    .returning({ id: task.id })
  const detail: MergeDetail = {
    branch: 'factory/7',
    sha: VERIFIED,
    attempts: 1,
    costUsd: 0.42,
    agentSummary: 'added truncate',
    reviewer: 'fake-reviewer',
    title: 'Add truncate (#7)',
    issueTitle: 'Add truncate',
    pullRequestBody: 'body',
  }
  await db.insert(stageEvent).values({ taskId: t.id, stage: 'merge', detail })
  await db.insert(review).values({
    taskId: t.id,
    round: 1,
    sha: VERIFIED,
    reviewer: 'fake-reviewer',
    verdict: 'approve',
    summary: 'fine',
    findings: [],
  })
  await db.insert(evidence).values({
    taskId: t.id,
    sha: VERIFIED,
    name: 'test',
    command: 'pnpm test',
    exitCode: 0,
    timedOut: false,
    passed: true,
    output: '',
    durationMs: 1,
  })
  return t.id
}

/** The pull request a handoff left as a draft, which the job takes again. */
const draftPull = () =>
  repo().pullRequest({
    number: 12,
    headRef: 'factory/7',
    baseRef: 'develop',
    headSha: VERIFIED,
    draft: true,
    title: '[needs a person] Add truncate (#7)',
    autoMerge: false,
    mergeableState: 'blocked',
  })

async function waiting(): Promise<{ taskId: number; url: string }> {
  const pull = draftPull()
  const taskId = await approvedTask()
  const result = await mergeTask(runDeps(), taskId, VERIFIED)
  expect(result).toMatchObject({ status: 'done', pullRequestUrl: pull.url })
  return { taskId, url: pull.url }
}

const taskRow = async (taskId: number) =>
  (await getDb().select().from(task).where(eq(task.id, taskId)))[0]

describe('a repository that keeps the merge (#1550)', () => {
  it('approved work waits at its open pull request, marked ready, with nothing merged', async () => {
    const { taskId, url } = await waiting()

    const row = await taskRow(taskId)
    expect(row).toMatchObject({
      stage: 'done',
      awaitingCiSha: VERIFIED,
      mergedSha: null,
      pullRequestUrl: url,
    })
    const [done] = await getDb()
      .select({ detail: stageEvent.detail })
      .from(stageEvent)
      .where(eq(stageEvent.stage, 'done'))
    expect(done.detail).toMatchObject({ delivery: 'pull_request', sha: VERIFIED })
    expect(api.callsTo('markReadyForReview')).toEqual([[12, 'Add truncate (#7)']])
    expect(api.callsTo('requiredChecks')).toEqual([])
    nothingMerged()
  })

  it('waits while nobody merged it, and sends the work back when a required check fails', async () => {
    const { taskId } = await waiting()
    repo().report(VERIFIED, { name: 'CI gate', state: 'pending' })

    expect(await pollAwaitingIntegrations(ciDeps())).toMatchObject({ waiting: 1, toPerson: [] })

    repo().clearChecks(VERIFIED)
    repo().report(VERIFIED, { name: 'CI gate', state: 'failure', detail: 'boom' })
    expect(await pollAwaitingIntegrations(ciDeps())).toMatchObject({ sentBack: [taskId] })
    expect(sentBack.map((s) => s.taskId)).toEqual([taskId])
    nothingMerged()
  })

  it('a required check failed while its pull request is in the merge queue: nothing is sent back and the task waits with the reason (#1625)', async () => {
    const { taskId, url } = await waiting()
    repo().mergeQueues.set('develop', 'SQUASH')
    repo().mergeQueued.add(12)
    repo().clearChecks(VERIFIED)
    repo().report(VERIFIED, { name: 'CI gate', state: 'failure', detail: 'boom' })

    const result = await pollAwaitingIntegrations(ciDeps())

    expect(result).toMatchObject({ waiting: 1, sentBack: [], toPerson: [], errors: [] })
    expect(result.inMergeQueue).toEqual([
      { taskId, reason: expect.stringContaining(`${url} is in the merge queue`) },
    ])
    expect(sentBack).toEqual([])
    expect(await taskRow(taskId)).toMatchObject({ stage: 'done', awaitingCiSha: VERIFIED })
    nothingMerged()
  })

  it('once the pull request is out of the merge queue, the failed check sends the work back as before (#1625)', async () => {
    const { taskId } = await waiting()
    repo().mergeQueues.set('develop', 'SQUASH')
    repo().clearChecks(VERIFIED)
    repo().report(VERIFIED, { name: 'CI gate', state: 'failure', detail: 'boom' })

    const result = await pollAwaitingIntegrations(ciDeps())

    expect(result).toMatchObject({ sentBack: [taskId], inMergeQueue: [] })
    expect(sentBack.map((s) => s.taskId)).toEqual([taskId])
    expect(api.callsTo('pullRequestInMergeQueue')).toEqual([[12]])
    nothingMerged()
  })

  it('a merge by someone else integrates the task and closes its issue, with no promotion or tag', async () => {
    const { taskId } = await waiting()
    repo().pullRequest({
      number: 12,
      headRef: 'factory/7',
      baseRef: 'develop',
      headSha: VERIFIED,
      state: 'closed',
      merged: true,
      mergeCommitSha: 'rebased1',
    })

    expect(await pollAwaitingIntegrations(ciDeps())).toMatchObject({ merged: [taskId] })

    expect(await taskRow(taskId)).toMatchObject({
      stage: 'done',
      mergedSha: 'rebased1',
      awaitingCiSha: null,
    })
    const done = await getDb()
      .select({ detail: stageEvent.detail })
      .from(stageEvent)
      .where(eq(stageEvent.stage, 'done'))
      .orderBy(stageEvent.id)
    expect(done.at(-1)?.detail).toMatchObject({
      integratedBy: 'pull_request',
      mergedSha: 'rebased1',
      issueClosed: true,
    })
    expect(done.at(-1)?.detail).not.toHaveProperty('pendingCompletion')
    expect(api.callsTo('closeIssue')).toEqual([[7]])
    // The work branch goes, and only it: never the base (#1573).
    expect(api.callsTo('deleteBranch')).toEqual([['factory/7']])
    expect(repo().heads.has('develop')).toBe(true)
    expect(done.at(-1)?.detail).toMatchObject({ branchDeleted: 'factory/7' })
    // A second pass sees the same merge and does nothing.
    expect(await pollAwaitingIntegrations(ciDeps())).toMatchObject({ merged: [] })
    expect(await adoptPromotions({ db: getDb(), api, github })).toEqual({
      adopted: [],
      errors: [],
    })
    // The delete of the work branch, checked above, is the one move allowed.
    nothingMerged(['deleteBranch'])
  })

  it('release() refuses a pull-request-only repository', async () => {
    const taskId = await approvedTask()
    await getDb()
      .update(task)
      .set({ stage: 'done', mergedSha: 'rebased1' })
      .where(eq(task.id, taskId))

    const refused = release({ db: getDb(), github, api }, taskId, {
      bump: 'patch',
      actor: 'owner',
    })
    await expect(refused).rejects.toBeInstanceOf(ReleaseRefused)
    await expect(refused).rejects.toThrow(KEEPS_THE_MERGE)
    nothingMerged()
  })

  it('the release train skips it', async () => {
    const deps = {
      db: getDb(),
      github,
      api: {},
      readIssue: async () => {
        throw new Error('not read')
      },
      releaseMode: 'auto',
    } as unknown as ReleaseFactsDeps
    expect(await readReleaseFacts(deps)).toEqual([])
  })
})
