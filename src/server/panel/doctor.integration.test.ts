import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { DoctorItem, DoctorItemId } from '../../shared/panel'
import { FakeGithub, githubAnswered } from '../../test/fake-github'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentRun,
  configurationWatch,
  configurationWatchMonitor,
  ingress,
  repository,
  stageEvent,
  task,
} from '../db/schema'

import { createIssuesApi } from '../github/issues-api'
import { saveRepository } from './work'
import { FakeSandbox } from '../factory/fake-sandbox'
import { failStoppedProof, runProof, startProof } from './prove'
import { ActionRefused } from './actions'
import { repairRepository, repositoryDoctor, type DoctorDeps } from './doctor'

const NAME = 'Paulo/App'
const NOW = new Date('2026-11-13T12:00:00.000Z')
let fake = new FakeGithub()
const repo = () => fake.repo(NAME)

const deps = (): DoctorDeps => ({
  db: getDb(),
  openRouter: async () => ({ read: true, value: undefined }),
  loopTrace: async () => ({ read: true, value: undefined }),
  trust: async () => ({ read: true, value: undefined }),
  trustEvents: async () => ({ read: true, value: undefined }),
  provider: 'docker',
  github: fake.appClient(),
  api: fake,
  issues: fake,
  now: () => NOW,
})

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table stage_event, task, ingress, repository restart identity cascade',
  )
  await getDb().insert(repository).values({ fullName: NAME, enabled: true })
  fake = new FakeGithub()
  fake.app.events.push(
    'issue_comment',
    'pull_request',
    'pull_request_review',
    'pull_request_review_comment',
    'check_suite',
    'check_run',
  )
  repo().prepare().labels.add('factory').add('needs-approval')
  repo().files('workspace', { 'AGENTS.md': '# guide' })
})
afterAll(() => getStorageManager().dispose())

const saved = async () =>
  (await getDb().select().from(repository).where(eq(repository.fullName, NAME)))[0]
const found = (items: DoctorItem[], id: DoctorItemId) => items.find((i) => i.id === id)!
const check = async (id: DoctorItemId) => found((await repositoryDoctor(deps(), NAME)).items, id)

let seeded = 0
async function failedTask(error: string, at: Date) {
  const [delivery] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: `doctor-${++seeded}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [created] = await getDb()
    .insert(task)
    .values({
      ingressId: delivery.id,
      repository: 'paulo/app',
      issueNumber: seeded,
      issueTitle: 't',
      stage: 'failed',
    })
    .returning({ id: task.id })
  await getDb()
    .insert(stageEvent)
    .values({ taskId: created.id, stage: 'failed', detail: { error }, at })
  return created.id
}

describe('the doctor of a repository', () => {
  it('checks the latest security pass of this repository only', async () => {
    const taskId = await failedTask('error', NOW)
    const other = await failedTask('error', NOW)
    await getDb().update(task).set({ repository: 'other/app' }).where(eq(task.id, other))
    const pass = {
      taskId,
      role: 'security' as const,
      harness: 'codex',
      attempt: 1,
      durationMs: 10,
      ok: true,
    }
    await getDb()
      .insert(agentRun)
      .values([
        pass,
        { ...pass, taskId: other, model: 'other' },
        { ...pass, role: 'reviewer', model: 'review' },
      ])
    expect((await check('security_model')).status).toBe('blocked')
    await getDb()
      .insert(agentRun)
      .values({ ...pass, model: 'gpt-6.1-terra' })
    expect((await check('security_model')).status).toBe('ok')
  })

  it('finds nothing wrong with a repository that is ready, and keeps the report with its time', async () => {
    const report = await repositoryDoctor(deps(), 'paulo/app')

    expect(report.fullName).toBe(NAME)
    expect(report.at).toBe(NOW.toISOString())
    expect(found(report.items, 'branches').say).toEqual({
      code: 'ok_branches',
      values: { integration: 'workspace', preRelease: 'develop', release: 'main' },
    })
    expect(report.items.map((i) => [i.id, i.status])).toEqual([
      ['issues_disabled', 'ok'],
      ['app_access', 'ok'],
      ['app_events', 'ok'],
      ['branches', 'ok'],
      ['label', 'ok'],
      ['auto_merge', 'ok'],
      ['merge_queue', 'ok'],
      ['ci_silent', 'ok'],
      ['checks_parity', 'ok'],
      ['publish_mode', 'ok'],
      ['recipe', 'ok'],
      ['sandbox', 'ok'],
      ['provider_checks', 'unknown'],
      ['security_model', 'ok'],
      ['assistant_provider', 'ok'],
      ['looptrace', 'ok'],
      ['trust', 'ok'],
      ['trust_events', 'ok'],
      ['trust_guard', 'ok'],
      ['agent_guide', 'ok'],
      ['lockfile', 'ok'],
      ['test_entry', 'ok'],
      ['watch_monitor', 'ok'],
    ])
    expect(report.publishMode).toBe('none')
    const row = await saved()
    expect(row.doctor).toEqual(report)
    expect(row.publishMode).toBe('none')
  })

  const test = { name: 'test', command: 'npm test' }
  const changed = { ...test, command: 'npm run test:unit' }
  const request = async (command = test, offset = 0) => {
    const proof = await startProof(
      {
        db: getDb(),
        now: () => new Date(NOW.getTime() + offset),
        inTransaction: (work) => getDb().transaction((tx) => work(tx as never, async () => {})),
      },
      NAME,
      [{ name: 'install', command: 'npm ci' }, command],
    )
    return { repository: NAME, at: proof.at }
  }

  const finish = (
    job: { repository: string; at: string },
    outcome: 'docker' | 'e2b' | 'sandbox failure' = 'docker',
  ) =>
    runProof(
      {
        ...deps(),
        provider: outcome === 'e2b' ? 'e2b' : 'docker',
        sandbox: new FakeSandbox((command) => {
          if (command.includes('rev-parse HEAD')) return { stdout: 'a'.repeat(40) }
          if (outcome === 'sandbox failure' && command.endsWith(changed.command))
            throw new Error('sandbox stopped')
          return undefined
        }),
      },
      job,
    )

  it('clears the health finding after a proof on the configured provider alone', async () => {
    expect((await check('provider_checks')).status).toBe('unknown')
    await finish(await request())
    expect((await check('provider_checks')).status).toBe('ok')
    expect((await saved()).doctor?.items.every((item) => item.status === 'ok')).toBe(true)
  })

  it.each([
    'sandbox failure',
    'stopped job',
    'pending proof',
    'empty result',
    'missing proof',
  ] as const)('keeps a health finding despite an earlier Docker success (%s)', async (outcome) => {
    await finish(await request())
    expect((await check('provider_checks')).status).toBe('ok')
    const job = await request(changed, 1)
    if (outcome === 'sandbox failure') await finish(job, outcome)
    if (outcome === 'stopped job')
      expect(await failStoppedProof(getDb(), job, 'worker stopped')).toBe(true)
    if (outcome === 'missing proof') {
      await getDb()
        .update(repository)
        .set({ checksProof: null })
        .where(eq(repository.fullName, NAME))
    }
    if (outcome === 'empty result') {
      const proof = (await saved()).checksProof!
      await getDb()
        .update(repository)
        .set({ checksProof: { ...proof, status: 'done' } })
        .where(eq(repository.fullName, NAME))
    }
    if (outcome === 'sandbox failure' || outcome === 'stopped job') {
      expect((await saved()).checksProof?.status).toBe('failed')
    }
    expect((await check('provider_checks')).status).toBe('unknown')
    await finish(await request(changed, 2))
    expect((await check('provider_checks')).status).toBe('ok')
  })

  it('does not let a later E2B success revive an outdated Docker proof', async () => {
    await finish(await request())
    const old = (await saved()).checksProofByProvider.docker!
    await getDb()
      .update(repository)
      .set({
        checksProofByProvider: { docker: { ...old, at: NOW.toISOString() } },
      })
      .where(eq(repository.fullName, NAME))
    const job = await request(changed, 1)
    await finish(job, 'e2b')
    expect((await saved()).checksProofByProvider.e2b?.passed).toEqual(['install', 'test'])
    expect((await check('provider_checks')).status).toBe('unknown')
  })

  const saveChecks = (checks: (typeof test)[] | null) =>
    saveRepository(
      {
        db: getDb(),
        api: fake,
        github: {
          ...fake.appClient(),
          installations: async () => [],
          installationRepositories: async () => [],
          owner: async () => 'Paulo',
        },
        issues: createIssuesApi(async () => {
          throw new Error('unexpected issue request')
        }),
        agents: [],
        diagnose: (name) => repositoryDoctor(deps(), name),
        inTransaction: async () => {
          throw new Error('unexpected plan')
        },
      },
      NAME,
      { checks },
    )

  it.each([{ checks: null }, { checks: [] }])(
    'forgets a proof when settings clear the checks (%j)',
    async ({ checks }) => {
      await finish(await request())
      await saveChecks(checks)
      expect((await check('provider_checks')).status).toBe('unknown')
    },
  )

  it.each(['clear', 'edit', 'remove'] as const)(
    'requires fresh proof after restoring commands (%s)',
    async (action) => {
      await finish(await request())
      const original = (await saved()).checks!
      await saveChecks(
        action === 'clear' ? null : action === 'edit' ? [original[0], changed] : [original[0]],
      )
      if (action === 'remove') expect((await check('provider_checks')).status).toBe('ok')
      const restored = await saveChecks(original)
      expect(restored.unprovenChecks).toContain('test')
      expect((await check('provider_checks')).status).toBe('unknown')
      await finish(await request(test, 1))
      expect((await check('provider_checks')).status).toBe('ok')
    },
  )

  it('requires a retained proof commit matching the provider result', async () => {
    await finish(await request())
    await getDb()
      .update(repository)
      .set({ checksProvenSha: null })
      .where(eq(repository.fullName, NAME))
    expect((await check('provider_checks')).status).toBe('unknown')
  })

  it('requires the provider to have passed every saved check on the retained commit', async () => {
    await finish(await request())
    const docker = (await saved()).checksProofByProvider.docker!
    await getDb()
      .update(repository)
      .set({ checksProofByProvider: { docker: { ...docker, passed: ['install'] } } })
      .where(eq(repository.fullName, NAME))
    expect((await check('provider_checks')).status).toBe('unknown')
  })

  it('does not reuse a passing proof for a saved command that changed', async () => {
    await finish(await request())
    await getDb()
      .update(repository)
      .set({ checks: [changed], checksProven: [] })
      .where(eq(repository.fullName, NAME))
    expect((await check('provider_checks')).status).toBe('unknown')
  })

  it('reads GitHub with a token for that repository alone', async () => {
    await repositoryDoctor(deps(), 'paulo/app')
    expect(new Set(fake.calls.map((c) => `${c.repo} ${c.token}`))).toEqual(
      new Set([`${NAME} token-for-${NAME}`]),
    )
  })

  it('blocks on Issues turned off with the settings link, and is fine once they are on', async () => {
    repo().hasIssues = false

    expect(await check('issues_disabled')).toMatchObject({
      status: 'blocked',
      link: 'https://github.com/Paulo/App/settings',
      canRepair: false,
    })
    expect(found((await saved()).doctor!.items, 'issues_disabled').status).toBe('blocked')

    repo().hasIssues = true
    expect((await check('issues_disabled')).status).toBe('ok')
    expect(found((await saved()).doctor!.items, 'issues_disabled').status).toBe('ok')
  })

  it('names a required check of the integration branch that no check of the factory matches', async () => {
    repo().required.set('workspace', ['test', 'static-gates'])
    await getDb()
      .update(repository)
      .set({ checks: [{ name: 'test', command: 'pnpm test' }] })

    const item = await check('checks_parity')

    expect(item.status).toBe('warn')
    expect(item.cause).toContain('workspace requires static-gates, and no check of the factory')
  })

  it('counts the checks of the recipe and the changeset check as checks of the factory', async () => {
    repo().required.set('workspace', ['lint', 'changeset', 'test'])
    repo().files('main', {
      '.factory/setup.json': JSON.stringify({ checks: [{ name: 'lint', command: 'pnpm lint' }] }),
    })
    repo().files('develop', { '.changeset/config.json': '{}' })

    expect((await check('checks_parity')).cause).toContain('workspace requires test, and')
  })

  it('reports as unknown, not as fine, what a failing GitHub did not let it read', async () => {
    fake.fail('repositorySettings', githubAnswered(502, 'reading Paulo/App', 'Bad Gateway'))

    const report = await repositoryDoctor(deps(), NAME)

    const issues = found(report.items, 'issues_disabled')
    expect(issues.status).toBe('unknown')
    expect(issues.cause).toContain('reading the settings of Paulo/App failed (GitHub answered 502')
    expect(found(report.items, 'branches').status).toBe('unknown')
    expect(found(report.items, 'label').status).toBe('ok')
  })

  it('reports every reading of GitHub as unknown when no token can be had', async () => {
    fake.unreached.add(NAME)

    const report = await repositoryDoctor(deps(), NAME)

    expect(found(report.items, 'app_access')).toMatchObject({
      status: 'blocked',
      cause: 'The GitHub App does not reach Paulo/App.',
    })
    for (const id of ['issues_disabled', 'branches', 'label', 'ci_silent', 'recipe'] as const) {
      expect(found(report.items, id).status).toBe('unknown')
      expect(found(report.items, id).cause).toContain('minting a token for Paulo/App failed')
    }
    expect(report.publishMode).toBeNull()
  })

  it('keeps the publish mode it knew when it cannot be read again', async () => {
    repo().files('develop', { '.changeset/config.json': '{}' })
    expect((await repositoryDoctor(deps(), NAME)).publishMode).toBe('changesets')

    fake.fail('listDirectory', githubAnswered(502, 'listing .changeset'))
    const again = await repositoryDoctor(deps(), NAME)

    expect(found(again.items, 'publish_mode').status).toBe('unknown')
    expect(again.publishMode).toBeNull()
    expect((await saved()).publishMode).toBe('changesets')
  })

  it('finds a release workflow that runs on a tag, and compares the manifest with the next tag', async () => {
    repo().files('develop', {
      '.github/workflows/ci.yml': 'on:\n  push:\n    branches: [main]\n',
      '.github/workflows/release.yaml': 'on:\n  push:\n    tags: ["v*"]\n',
      '.github/workflows/notes.md': 'on:\n  push:\n    tags: ["v*"]\n',
      'package.json': '{"version":"0.3.0"}',
    })
    repo().tags.add('v0.3.0')

    const report = await repositoryDoctor(deps(), NAME)

    expect(report.publishMode).toBe('tag')
    const item = found(report.items, 'publish_mode')
    expect(item.status).toBe('warn')
    expect(item.cause).toContain('.github/workflows/release.yaml runs on a tag')
    expect(item.cause).toContain('is at 0.3.0, while the next tag would be v0.3.1')
  })

  it('reads the publish mode on the release branch while there is no pre-release branch', async () => {
    repo().heads.delete('develop')
    repo().files('main', { '.changeset/config.json': '{}' })

    expect((await repositoryDoctor(deps(), NAME)).publishMode).toBe('changesets')
  })

  it('blocks on a required check that reported on no recent commit or pull request', async () => {
    repo().required.set('workspace', ['test'])
    repo().log('workspace', ['c1', 'c2'])
    repo().pullRequest({ baseRef: 'workspace', headSha: 'p1' })
    repo().checkRun('c1', { name: 'other' })

    expect(await check('ci_silent')).toMatchObject({ status: 'blocked' })

    repo().checkRun('p1', { name: 'test', conclusion: 'failure' })
    expect((await check('ci_silent')).status).toBe('ok')
  })

  it('blocks when checks are required and the repository does not allow auto-merge', async () => {
    repo().required.set('workspace', ['test'])
    repo().allowAutoMerge = false

    expect((await check('auto_merge')).status).toBe('blocked')
  })

  it('blocks on a recipe that cannot be used, and warns of domains waiting for approval', async () => {
    repo().files('main', { '.factory/setup.json': '{"egress":["*"]}' })
    const broken = await check('recipe')
    expect(broken.status).toBe('blocked')
    expect(broken.cause).toMatch(/cannot be used: egress.0 is not a hostname/)
    expect(broken.link).toBe('https://github.com/Paulo/App/blob/main/.factory/setup.json')

    repo().files('main', { '.factory/setup.json': '{"egress":["a.example.org"]}' })
    const waiting = await check('recipe')
    expect(waiting.status).toBe('warn')
    expect(waiting.cause).toContain('a.example.org')
  })

  it('blocks on the sandbox provider refusing the latest run, until a sandbox starts again', async () => {
    await failedTask('GitHub answered 502 reading the issue', new Date('2026-11-13T11:00:00Z'))
    const refused = await failedTask(
      'the sandbox did not start: 403: team is blocked: spend_limit',
      new Date('2026-11-13T10:00:00Z'),
    )

    expect(await check('sandbox')).toMatchObject({ status: 'blocked', link: `/tasks/${refused}` })

    await getDb()
      .insert(stageEvent)
      .values({ taskId: refused, stage: 'plan', at: new Date('2026-11-13T10:30:00Z') })
    expect((await check('sandbox')).status).toBe('ok')
  })

  it('does not take the failures of another repository for its own', async () => {
    const other = await failedTask('Status code 402', new Date('2026-11-13T10:00:00Z'))
    await getDb().update(task).set({ repository: 'paulo/other' }).where(eq(task.id, other))

    expect((await check('sandbox')).status).toBe('ok')
  })

  it("shows the last deliveries of each open watch's monitor and warns of a failed one", async () => {
    const taskId = await failedTask('error', NOW)
    const watch = async (sha: string, status: 'watching' | 'clear', monitorId: string) => {
      const [w] = await getDb()
        .insert(configurationWatch)
        .values({
          taskId,
          repository: NAME,
          issueNumber: 1,
          sha,
          pullRequestNumber: 2,
          integratedAt: NOW,
          status,
        })
        .returning({ id: configurationWatch.id })
      await getDb()
        .insert(configurationWatchMonitor)
        .values({
          watchId: w.id,
          monitorId,
          sealedSecret: 'v1.x',
          windowSize: 30,
          breachCount: 17,
          rateThreshold: 17 / 30,
          baselineRate: 0.4,
          baselineOutcomes: 0,
        })
    }
    await watch('a1', 'watching', 'mon_open')
    await watch('a2', 'clear', 'mon_ended')
    const asked: string[] = []
    const failed = {
      id: 'msg_1',
      eventType: 'monitor.breached',
      status: 'failed' as const,
      attempts: 5,
      lastResponseStatus: 503,
      createdAt: '2026-11-13T11:00:00.000Z',
    }
    const monitors = {
      deliveries: async (id: string) => {
        asked.push(id)
        return [failed]
      },
    }

    const item = found(
      (await repositoryDoctor({ ...deps(), monitors }, NAME)).items,
      'watch_monitor',
    )

    expect(asked).toEqual(['mon_open'])
    expect(item.status).toBe('warn')
    expect(item.say?.values.monitor).toBe('mon_open')
    expect(item.cause).toContain('failed at 2026-11-13T11:00:00.000Z after 5 attempts (503)')
    // Without LoopTrace to ask, an open monitor's deliveries are not known.
    expect((await check('watch_monitor')).status).toBe('unknown')
  })

  it('refuses a repository the factory does not know', async () => {
    await expect(repositoryDoctor(deps(), 'paulo/unknown')).rejects.toThrow(ActionRefused)
  })
})

describe('repairing what the doctor found', () => {
  it('creates the missing branches through ensureBranches, and answers with the new report', async () => {
    repo().heads.delete('develop')
    expect(await check('branches')).toMatchObject({ status: 'blocked', canRepair: true })

    const report = await repairRepository(deps(), 'paulo/app', 'branches')

    expect(fake.answered('createBranch')).toEqual([['develop', 'a'.repeat(40)]])
    expect(found(report.items, 'branches').status).toBe('ok')
    expect((await saved()).doctor).toEqual(report)
  })

  it('creates the integration branch the owner chose, from the release branch the owner chose', async () => {
    await getDb().update(repository).set({ baseBranch: 'staging', releaseBranch: 'stable' })
    repo().heads.set('stable', 'd'.repeat(40))

    const report = await repairRepository(deps(), NAME, 'branches')
    expect(found(report.items, 'branches').say?.values).toEqual({
      integration: 'staging',
      preRelease: 'develop',
      release: 'stable',
    })

    expect(fake.answered('createBranch')).toEqual([['staging', 'd'.repeat(40)]])
  })

  it('says why when the branches cannot be created', async () => {
    await getDb().update(repository).set({ baseBranch: 'main' })

    await expect(repairRepository(deps(), NAME, 'branches')).rejects.toThrow(
      /Paulo\/App could not be repaired: .*cannot be main, the release branch/,
    )
  })

  it.each(['factory', 'needs-approval'])('creates the missing %s label', async (label) => {
    repo().labels.delete(label)
    expect(await check('label')).toMatchObject({ status: 'warn', canRepair: true })

    const report = await repairRepository(deps(), NAME, 'label')

    expect(repo().labels.has(label)).toBe(true)
    expect(found(report.items, 'label').status).toBe('ok')
  })

  it('refuses an item the factory cannot repair, with the reason, and touches nothing', async () => {
    repo().hasIssues = false

    const refused = repairRepository(deps(), NAME, 'issues_disabled')

    await expect(refused).rejects.toThrow(ActionRefused)
    await expect(refused).rejects.toThrow(
      'the factory cannot repair issues_disabled itself: the GitHub App has no permission to change the settings of a repository',
    )
    expect(fake.calls).toEqual([])
    expect((await saved()).doctor).toBeNull()
  })

  it('refuses a repository the factory does not know', async () => {
    await expect(repairRepository(deps(), 'paulo/unknown', 'label')).rejects.toThrow(
      /not a repository the factory knows/,
    )
  })
})
