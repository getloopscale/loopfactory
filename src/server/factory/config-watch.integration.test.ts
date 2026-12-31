import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { configurationWatch, evidence, ingress, stageEvent, task } from '../db/schema'
import type { GithubApp } from '../github/app'
import { FakeGithub } from '../../test/fake-github'

import { pollConfigurationWatches, startConfigurationWatches } from './config-watch'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table configuration_watch, evidence, stage_event, task, ingress restart identity cascade',
  )
  api = new FakeGithub()
  api.repo(FACTORY).pullRequest({
    number: 12,
    headRef: 'factory/1',
    baseRef: 'workspace',
    state: 'closed',
    merged: true,
    mergeCommitSha: MERGE,
  })
  labelled = []
})
afterAll(() => getStorageManager().dispose())

const FACTORY = 'getloopscale/loopfactory'
const MERGE = 'merge0001abcdef'
const INTEGRATED = new Date('2026-12-10T12:00:00Z')
const AFTER = new Date('2026-12-14T06:00:00Z')
const PROMPT = 'src/server/agents/prompts/builder.ts'

let api = new FakeGithub()
let labelled: number[] = []
const github: GithubApp = { installationToken: async () => ({ token: 't', expiresAt: new Date() }) }

let seeded = 0
const minutes = (at: Date, n: number) => new Date(at.getTime() + n * 60_000)

/** A task and its run's events, each `[stage, detail, at]`, in the order given. */
async function taskWith(
  repository: string,
  events: [string, Record<string, unknown>, Date][],
): Promise<number> {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `cw-${++seeded}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'c',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository,
      issueNumber: seeded,
      issueTitle: `Task ${seeded}`,
      stage: events[events.length - 1][0] as 'done',
      pullRequestUrl: `https://github.com/${repository}/pull/12`,
    })
    .returning({ id: task.id })
  for (const [stage, detail, at] of events) {
    await db.insert(stageEvent).values({ taskId: t.id, stage: stage as 'done', detail, at })
  }
  return t.id
}

/**
 * The factory's own integration of a change to the builder's prompt, with or without a handoff before it. With
 * `evaluated`, the handoff is the draft an evaluation held, and the merge after it is the one a passed evaluation
 * entered by itself (#1482).
 */
async function integration(
  options: { handoff?: boolean; evaluated?: boolean; paths?: string[]; repository?: string } = {},
) {
  const at = INTEGRATED
  const repository = options.repository ?? FACTORY
  const change = {
    sha: 'head1',
    added: 3,
    removed: 1,
    testAdded: 0,
    testRemoved: 0,
    files: 1,
    paths: options.paths ?? [PROMPT],
  }
  return taskWith(repository, [
    ['intake', {}, minutes(at, -60)],
    ...(options.handoff
      ? ([['handoff', { cause: 'agent_configuration' }, minutes(at, -10)]] as [
          string,
          Record<string, unknown>,
          Date,
        ][])
      : []),
    ...(options.evaluated
      ? ([['merge', { sha: 'head1', evaluation: { commit: 'head1' } }, minutes(at, -5)]] as [
          string,
          Record<string, unknown>,
          Date,
        ][])
      : []),
    [
      'done',
      {
        sha: 'head1',
        mergedSha: MERGE,
        pullRequestUrl: `https://github.com/${repository}/pull/12`,
        change,
      },
      at,
    ],
  ])
}

/** A delivered run of another repository whose first verification passed or not. */
async function delivery(at: Date, passed: boolean) {
  const sha = `s${seeded + 1}`
  const id = await taskWith('paulo/app', [
    ['intake', {}, at],
    ['verify', { sha }, minutes(at, 1)],
    ['done', { sha }, minutes(at, 5)],
  ])
  await getDb()
    .insert(evidence)
    .values({
      taskId: id,
      name: 'test',
      command: 'pnpm test',
      sha,
      exitCode: passed ? 0 : 1,
      timedOut: false,
      passed,
      output: '',
      durationMs: 1,
      at: minutes(at, 2),
    })
}

/** Ten days before the integration where most first verifications pass, then three days after it. */
async function deliveries(afterPassed: boolean[]) {
  for (let d = 1; d <= 10; d++) {
    const values = d % 2 === 0 ? [true, true, true] : [true, true, false]
    for (const [k, passed] of values.entries()) {
      await delivery(new Date(`2026-12-${String(d).padStart(2, '0')}T0${k + 1}:00:00Z`), passed)
    }
  }
  for (const d of [11, 12, 13]) {
    for (const [k, passed] of afterPassed.entries()) {
      await delivery(new Date(`2026-12-${d}T0${k + 1}:00:00Z`), passed)
    }
  }
}

const poll = (now = AFTER) =>
  pollConfigurationWatches({
    db: getDb(),
    github,
    api,
    issues: {
      ensureLabel: async () => {},
      addLabels: async (_repo, _token, issueNumber) => {
        labelled.push(issueNumber)
      },
    },
    now: () => now,
  })
const watches = () => getDb().select().from(configurationWatch)

describe('startConfigurationWatches', () => {
  it('starts a watch only for configuration the factory integrated by itself, once per merge commit', async () => {
    const own = await integration()
    await integration({ handoff: true })
    await integration({ paths: ['src/server/factory/run.ts'] })
    await integration({ repository: 'paulo/app' })

    const started = await startConfigurationWatches(getDb(), AFTER)
    expect(started).toHaveLength(1)
    expect(await startConfigurationWatches(getDb(), AFTER)).toEqual([])
    const [w] = await watches()
    expect(w).toMatchObject({
      taskId: own,
      repository: FACTORY,
      sha: MERGE,
      pullRequestNumber: 12,
      status: 'watching',
    })
    expect(w.integratedAt.toISOString()).toBe(INTEGRATED.toISOString())
  })

  it('watches a held change that a passed evaluation integrated by itself after its draft', async () => {
    const evaluated = await integration({ handoff: true, evaluated: true })

    expect(await startConfigurationWatches(getDb(), AFTER)).toHaveLength(1)
    const [w] = await watches()
    expect(w).toMatchObject({ taskId: evaluated, sha: MERGE, status: 'watching' })
  })
})

describe('pollConfigurationWatches', () => {
  it('opens one revert for the merge commit when first_pass_checks falls below its band', async () => {
    const own = await integration()
    await deliveries([false, false, true])

    const first = await poll()
    const second = await poll(new Date('2026-12-14T08:00:00Z'))

    const reverts = api.answered('revertPullRequest')
    expect(reverts).toHaveLength(1)
    expect(reverts[0][0]).toBe(12)
    expect(reverts[0][1].body).toContain('first_pass_checks')
    expect(first.reverted).toHaveLength(1)
    expect(second.reverted).toEqual([])
    const [w] = await watches()
    expect(w.status).toBe('reverted')
    expect(w.indicator).toBe('first_pass_checks')
    expect(w.revertUrl).toMatch(/\/pull\/\d+$/)
    const [row] = await getDb().select().from(task).where(eq(task.id, own))
    expect(labelled).toEqual([row.issueNumber])
    expect(api.answered('commentOnIssue')).toHaveLength(1)
    expect(api.callsTo('mergePullRequest')).toHaveLength(0)
  })

  it('opens nothing while the indicator stays inside its band', async () => {
    await integration()
    await deliveries([true, true, false])

    const result = await poll()
    expect(result.waiting).toBe(1)
    expect(api.callsTo('revertPullRequest')).toHaveLength(0)
    expect(labelled).toEqual([])
    expect((await watches())[0].status).toBe('watching')
  })
})
