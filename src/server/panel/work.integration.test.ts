import { loadRepoConfig } from '../factory/repo-config'
import { ownerAdjustment, proposeAdjustment } from '../factory/overlay-store'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { overlayAdjustment, plan, planItem, repository, task } from '../db/schema'
import type { ReachableRepository } from '../github/app'
import type { IssuesApi, NewIssue } from '../github/issues-api'

import { writeKnowledgeConfig } from '../knowledge/store'

import { FakeGithub } from '../../test/fake-github'
import { GET } from '../routes/panel/repositories'
import { PUT } from '../routes/panel/repositories/[owner]/[name]'

import { ActionRefused } from './actions'
import { repositoryDoctor } from './doctor'
import {
  createJob,
  createPlan,
  createPlanIssues,
  getPlan,
  listPlans,
  listRepositories,
  saveRepository,
  savePlanItems,
  startIssue,
  startPlanItem,
  type WorkDeps,
} from './work'

// The routes build their dependencies from the environment; here they get this suite's fakes.
vi.mock('./deps', async (original) => ({
  ...(await original<typeof import('./deps')>()),
  workDeps: () => deps(),
}))

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  // The route answers its empty "not configured" view unless the App's variables are set; here the App is the fake.
  vi.stubEnv('GITHUB_APP_ID', '1')
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY_PATH', '/keys/app.pem')
  api = new FakeGithub()
  await getPool().query('truncate table plan_item, plan, repository restart identity cascade')
  world.reachable = [
    { fullName: 'Paulo/App', private: true, defaultBranch: 'main' },
    { fullName: 'paulo/other', private: false, defaultBranch: 'trunk' },
  ]
  world.listing = undefined
  world.created = []
  world.labels = []
  world.milestones = []
  world.added = []
  world.failOn = undefined
  world.queued = []
  world.ownerFails = false
})
afterEach(() => vi.unstubAllEnvs())
afterAll(() => getStorageManager().dispose())

const world = {
  reachable: [] as ReachableRepository[],
  listing: undefined as Error | undefined,
  created: [] as { repo: string; issue: NewIssue }[],
  labels: [] as string[],
  milestones: [] as string[],
  added: [] as { issue: number; labels: string[] }[],
  installations: [
    {
      id: 9,
      account: 'paulo',
      type: 'User' as const,
      selection: 'all' as const,
      url: 'https://github.com/settings/installations/9',
    },
  ],
  owner: 'paulo' as string,
  ownerFails: false,
  failOn: undefined as number | undefined,
  queued: [] as number[],
  tokens: [] as string[],
}

const issues: IssuesApi = {
  async createIssue(repo, _token, issue) {
    if (world.failOn !== undefined && world.created.length === world.failOn) {
      throw new Error('GitHub answered 502 creating an issue')
    }
    world.created.push({ repo, issue })
    const number = 100 + world.created.length
    return { number, url: `https://github.com/${repo}/issues/${number}` }
  },
  async ensureLabel(_r, _t, label) {
    world.labels.push(label.name)
  },
  async createMilestone(_r, _t, m) {
    world.milestones.push(m.title)
    return 7
  },
  async addLabels(_r, _t, issue, labels) {
    world.added.push({ issue, labels })
  },
  async removeLabel() {
    throw new Error('the repositories page takes no label off')
  },
  async updateIssueBody() {
    throw new Error('the panel does not rewrite an issue body')
  },
  async reopenIssue() {
    throw new Error('the panel does not reopen an issue')
  },
}

let api = new FakeGithub()
const repo = () => api.repo('paulo/app')
/** The branches `createBranch` made, in order. */
const created = () => api.answered('createBranch').map(([branch]) => branch)

const deps = (): WorkDeps => ({
  db: getDb(),
  api,
  diagnose: (fullName) =>
    repositoryDoctor({ db: getDb(), github: api.appClient(), api, issues: api }, fullName),
  github: {
    async installationToken(repo) {
      world.tokens.push(repo)
      return { token: 't', expiresAt: new Date(Date.now() + 3_600_000) }
    },
    async installationRepositories() {
      if (world.listing) throw world.listing
      return world.reachable
    },
    async installations() {
      return world.installations
    },
    async owner() {
      if (world.ownerFails) throw new Error('no')
      return world.owner
    },
  },
  issues,
  installUrl: 'https://github.com/apps/x/installations/new',
  agents: ['claude-code', 'codex'],
  inTransaction: (work) =>
    getDb().transaction((tx) =>
      work(tx as never, async (planId) => void world.queued.push(planId)),
    ),
})

const enable = async () => {
  await saveRepository(deps(), 'paulo/app', { enabled: true })
}

describe('the repositories page', () => {
  it('lists what the App reaches with what is saved about each, and none is enabled by default', async () => {
    const view = await listRepositories(deps())
    expect(view.installUrl).toBe('https://github.com/apps/x/installations/new')
    expect(view.agents).toEqual(['claude-code', 'codex'])
    expect(view.repositories.map((r) => [r.fullName, r.enabled, r.reachable])).toEqual([
      ['Paulo/App', false, true],
      ['paulo/other', false, true],
    ])
    expect(view.repositories[1]).toMatchObject({ private: false, defaultBranch: 'trunk' })
  })

  it('says where the App is installed and who owns it, so a private App is opened by its owner', async () => {
    const view = await listRepositories(deps())
    expect(view.installations).toEqual([
      { account: 'paulo', selection: 'all', url: 'https://github.com/settings/installations/9' },
    ])
    expect(view.owner).toBe('paulo')
  })

  it('still lists the repositories when the owner cannot be read', async () => {
    world.ownerFails = true
    const view = await listRepositories(deps())
    expect(view.owner).toBeNull()
    expect(view.repositories).toHaveLength(2)
  })

  it('enables a repository under the name GitHub gives it, whatever case was asked for', async () => {
    expect(await saveRepository(deps(), 'paulo/app', { enabled: true })).toMatchObject({
      fullName: 'Paulo/App',
    })
    const view = await listRepositories(deps())
    expect(view.repositories.find((r) => r.fullName === 'Paulo/App')?.enabled).toBe(true)
    expect(await getDb().select().from(repository)).toMatchObject([
      { fullName: 'Paulo/App', enabled: true },
    ])
  })

  it('runs the doctor on a repository it enables, answers with the report and keeps it', async () => {
    const { doctor } = await saveRepository(deps(), 'paulo/app', { enabled: true })

    expect(doctor?.fullName).toBe('Paulo/App')
    expect(doctor?.items.find((i) => i.id === 'branches')?.status).toBe('ok')
    expect((await getDb().select().from(repository))[0].doctor).toEqual(doctor)
  })

  it('enables a repository the doctor finds blocked, and shows what blocks it', async () => {
    repo().hasIssues = false

    const { doctor } = await saveRepository(deps(), 'paulo/app', { enabled: true })

    expect(doctor?.items.find((i) => i.id === 'issues_disabled')).toMatchObject({
      status: 'blocked',
      link: 'https://github.com/Paulo/App/settings',
    })
    expect(await getDb().select().from(repository)).toMatchObject([
      { fullName: 'Paulo/App', enabled: true },
    ])
  })

  it('does not run the doctor on a save that enables nothing', async () => {
    await enable()
    const examined = () => api.callsTo('repositorySettings').length
    const before = examined()

    expect(await saveRepository(deps(), 'paulo/app', { harness: 'codex' })).toEqual({
      fullName: 'Paulo/App',
      unprovenChecks: [],
      unprovenIntegrationChecks: [],
    })
    expect(await saveRepository(deps(), 'paulo/app', { enabled: false })).toEqual({
      fullName: 'Paulo/App',
      unprovenChecks: [],
      unprovenIntegrationChecks: [],
    })
    expect(before).toBe(1)
    expect(examined()).toBe(1)
  })

  it('refuses to enable a repository the App does not reach', async () => {
    await expect(saveRepository(deps(), 'paulo/secret', { enabled: true })).rejects.toThrow(
      /not one of the repositories the GitHub App can reach/,
    )
    expect(await getDb().select().from(repository)).toEqual([])
  })

  it('refuses to enable the knowledge repository, so an agent never changes the rules it is held to', async () => {
    await writeKnowledgeConfig(getDb(), { repository: 'paulo/App', branch: null })
    try {
      await expect(saveRepository(deps(), 'paulo/app', { enabled: true })).rejects.toThrow(
        /Paulo\/App is the knowledge base of the factory; its rules change only through a pull request the owner merges/,
      )
      expect(await getDb().select().from(repository)).toEqual([])
      expect(created()).toEqual([])
    } finally {
      await writeKnowledgeConfig(getDb(), null)
    }
  })

  it('still disables the knowledge repository, and saves what else is asked of it', async () => {
    await enable()
    await writeKnowledgeConfig(getDb(), { repository: 'paulo/app', branch: null })
    try {
      await saveRepository(deps(), 'paulo/app', { enabled: false })
      expect(await getDb().select().from(repository)).toMatchObject([{ enabled: false }])
    } finally {
      await writeKnowledgeConfig(getDb(), null)
    }
  })

  it('refuses when GitHub cannot be asked, instead of saving blind', async () => {
    world.listing = new Error('GitHub answered 401 listing installations')
    await expect(saveRepository(deps(), 'paulo/app', { enabled: true })).rejects.toThrow(
      /could not be asked/,
    )
  })

  it('still shows what is saved when GitHub cannot be asked, and says why', async () => {
    await enable()
    world.listing = new Error('GitHub answered 502 listing repositories')
    const view = await listRepositories(deps())
    expect(view.error).toBe('GitHub answered 502 listing repositories')
    expect(view.repositories).toMatchObject([
      { fullName: 'Paulo/App', enabled: true, reachable: false },
    ])
  })

  it('keeps an enabled repository the App stopped reaching, marked as unreachable', async () => {
    await enable()
    world.reachable = [world.reachable[1]]
    const view = await listRepositories(deps())
    expect(view.repositories.map((r) => [r.fullName, r.reachable])).toEqual([
      ['paulo/other', true],
      ['Paulo/App', false],
    ])
  })

  it('saves the checks, domains, agents and release mode, and clears checks with null', async () => {
    await enable()
    await saveRepository(deps(), 'paulo/app', {
      checks: [{ name: 'unit', command: '  pnpm test  ' }],
      egress: ['PyPI.org', 'pypi.org', 'files.pythonhosted.org'],
      harness: 'codex',
      reviewer: 'claude-code',
      releaseMode: 'trial',
    })
    let [row] = await getDb().select().from(repository)
    expect(row).toMatchObject({
      checks: [{ name: 'unit', command: 'pnpm test' }],
      egress: ['pypi.org', 'files.pythonhosted.org'],
      harness: 'codex',
      reviewer: 'claude-code',
      releaseMode: 'trial',
      enabled: true,
    })

    await saveRepository(deps(), 'paulo/app', { checks: null, harness: null, releaseMode: null })
    ;[row] = await getDb().select().from(repository)
    expect(row).toMatchObject({
      checks: null,
      harness: null,
      releaseMode: null,
      reviewer: 'claude-code',
    })
  })

  it('saves the fixes trimmed, and refuses one that is empty, long or on several lines', async () => {
    await enable()
    await saveRepository(deps(), 'paulo/app', { fixes: ['  pnpm prettier --write .  '] })
    const [row] = await getDb().select().from(repository)
    expect(row.fixes).toEqual(['pnpm prettier --write .'])
    for (const fixes of [[''], ['a\nb'], ['x'.repeat(501)], Array(9).fill('x')]) {
      await expect(saveRepository(deps(), 'paulo/app', { fixes })).rejects.toThrow()
    }
  })

  describe('the run limit through the settings endpoints', () => {
    // The route as the server runs it: the body is parsed by the schema the route declares, and the handler
    // answers with a Response or the value it returns.
    type Call = (ctx: { params: unknown; body: unknown }) => Promise<unknown>
    const put = async (body: unknown) => {
      const parsed = PUT.body!.safeParse(body)
      if (!parsed.success) return { status: 400 }
      const out = (await (PUT.handler as unknown as Call)({
        params: PUT.params!.parse({ owner: 'paulo', name: 'app' }),
        body: parsed.data,
      })) as Response | object
      return out instanceof Response ? { status: out.status } : { status: 200 }
    }
    const listed = async () => {
      const view = (await (GET.handler as unknown as Call)({ params: {}, body: {} })) as {
        repositories: { fullName: string; runLimitMinutes: number | null }[]
      }
      return view.repositories.find((r) => r.fullName === 'Paulo/App')?.runLimitMinutes
    }

    it('saves, reads back, refuses a value out of range, and clears with null', async () => {
      await enable()
      expect(await put({ runLimitMinutes: 150 })).toEqual({ status: 200 })
      expect(await listed()).toBe(150)

      expect(await put({ runLimitMinutes: 5 })).toEqual({ status: 400 })
      expect(await put({ runLimitMinutes: 241 })).toEqual({ status: 400 })
      expect(await put({ runLimitMinutes: 90.5 })).toEqual({ status: 400 })
      expect(await listed()).toBe(150)

      expect(await put({ runLimitMinutes: null })).toEqual({ status: 200 })
      expect(await listed()).toBeNull()
      const [row] = await getDb().select().from(repository)
      expect(row?.runLimitMinutes).toBeNull()
    })
  })

  describe('the lead time limits through the settings endpoints', () => {
    type Call = (ctx: { params: unknown; body: unknown }) => Promise<unknown>
    const put = async (body: unknown) => {
      const parsed = PUT.body!.safeParse(body)
      if (!parsed.success) return { status: 400 }
      const out = (await (PUT.handler as unknown as Call)({
        params: PUT.params!.parse({ owner: 'paulo', name: 'app' }),
        body: parsed.data,
      })) as Response | object
      return out instanceof Response ? { status: out.status } : { status: 200 }
    }
    const listed = async () => {
      const view = (await (GET.handler as unknown as Call)({ params: {}, body: {} })) as {
        repositories: {
          fullName: string
          leadTimeAtRiskMinutes: number | null
          leadTimeOverdueMinutes: number | null
        }[]
      }
      const r = view.repositories.find((x) => x.fullName === 'Paulo/App')
      return [r?.leadTimeAtRiskMinutes, r?.leadTimeOverdueMinutes]
    }

    it('saves both limits, refuses an at-risk limit that is not under the overdue one, and clears with null', async () => {
      await enable()
      expect(await put({ leadTimeAtRiskMinutes: 60, leadTimeOverdueMinutes: 240 })).toEqual({
        status: 200,
      })
      expect(await listed()).toEqual([60, 240])

      expect(
        (await put({ leadTimeAtRiskMinutes: 300, leadTimeOverdueMinutes: 240 })).status,
      ).not.toBe(200)
      expect(await put({ leadTimeAtRiskMinutes: 2 })).toEqual({ status: 400 })
      expect(await listed()).toEqual([60, 240])

      expect(await put({ leadTimeAtRiskMinutes: null, leadTimeOverdueMinutes: null })).toEqual({
        status: 200,
      })
      expect(await listed()).toEqual([null, null])
    })
  })

  it('creates the integration and pre-release branches when a repository is enabled, and touches none that exist', async () => {
    await enable()
    expect(created()).toEqual(['workspace', 'develop'])

    api = new FakeGithub()
    repo().prepare()
    await saveRepository(deps(), 'paulo/app', { harness: 'codex' })
    expect(created()).toEqual([])
  })

  describe('checks the owner types', () => {
    const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    const LINT = { name: 'lint', command: 'npm run lint' }
    const UNIT = { name: 'unit', command: 'pnpm test' }
    const passed = (check: typeof LINT) => ({
      ...check,
      status: 'passed' as const,
      exitCode: 0,
      durationMs: 5,
      output: '',
    })
    /** A repository whose two checks a proof ran and saved. */
    const proven = async () => {
      await saveRepository(deps(), 'paulo/app', { checks: [LINT, UNIT] })
      await getDb()
        .update(repository)
        .set({ checksProvenSha: SHA, checksProven: [passed(LINT), passed(UNIT)] })
    }
    const listed = async () => (await listRepositories(deps())).repositories[0]

    it('are saved as typed, and the answer names each as not proven', async () => {
      const answer = await saveRepository(deps(), 'paulo/app', {
        checks: [LINT, { name: 'unit', command: ' pnpm test ' }],
      })

      expect(answer).toEqual({
        fullName: 'Paulo/App',
        unprovenChecks: ['lint', 'unit'],
        unprovenIntegrationChecks: [],
      })
      const [row] = await getDb().select().from(repository)
      expect(row).toMatchObject({ checks: [LINT, UNIT], checksProvenSha: null, checksProven: [] })
      expect(await listed()).toMatchObject({
        checks: [LINT, UNIT],
        checksProvenSha: null,
        unprovenChecks: ['lint', 'unit'],
        checksProof: null,
      })
    })

    it('stay proven when the form sends them back as they were', async () => {
      await proven()

      const answer = await saveRepository(deps(), 'paulo/app', {
        checks: [LINT, UNIT],
        harness: 'codex',
      })

      expect(answer.unprovenChecks).toEqual([])
      expect(await listed()).toMatchObject({ checksProvenSha: SHA, unprovenChecks: [] })
    })

    it('lose the proof of the one the owner changed, and keep the others', async () => {
      await proven()

      const answer = await saveRepository(deps(), 'paulo/app', {
        checks: [LINT, { name: 'unit', command: 'pnpm test --all' }],
      })

      expect(answer.unprovenChecks).toEqual(['unit'])
      const [row] = await getDb().select().from(repository)
      expect(row.checksProvenSha).toBe(SHA)
      expect(row.checksProven.map((c) => c.name)).toEqual(['lint'])
    })

    it('keep their proof through a save that says nothing about checks', async () => {
      await proven()

      const answer = await saveRepository(deps(), 'paulo/app', { askQuestions: false })

      expect(answer.unprovenChecks).toEqual([])
      const [row] = await getDb().select().from(repository)
      expect(row).toMatchObject({ checksProvenSha: SHA, checks: [LINT, UNIT] })
      expect(row.checksProven).toHaveLength(2)
    })

    it('forget the proof when the owner clears them', async () => {
      await proven()

      const answer = await saveRepository(deps(), 'paulo/app', { checks: null })

      expect(answer.unprovenChecks).toEqual([])
      const [row] = await getDb().select().from(repository)
      expect(row).toMatchObject({ checks: null, checksProvenSha: null, checksProven: [] })
    })

    it('are listed with the last proof, and one whose job died is shown as failed', async () => {
      await proven()
      const proof = {
        fullName: 'Paulo/App',
        status: 'proving' as const,
        at: '2026-11-01T00:00:00.000Z',
        checks: [LINT],
        sha: null,
        limitMs: 900_000,
        results: [],
        saved: [],
        error: null,
      }
      await getDb().update(repository).set({ checksProof: proof })

      expect((await listed()).checksProof).toMatchObject({ status: 'failed', checks: [LINT] })
    })
  })

  describe('integration checks the owner types', () => {
    const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    const LINT = { name: 'lint', command: 'npm run lint' }
    const E2E = { name: 'e2e', command: 'pnpm test:e2e' }
    const DB = { name: 'db', command: 'pnpm test:db' }
    const passed = (check: typeof E2E) => ({
      ...check,
      status: 'passed' as const,
      exitCode: 0,
      durationMs: 5,
      output: '',
    })
    /** A repository whose two integration checks a proof ran and saved, and whose checks it did not. */
    const proven = async () => {
      await saveRepository(deps(), 'paulo/app', { checks: [LINT], integrationChecks: [E2E, DB] })
      await getDb()
        .update(repository)
        .set({
          integrationChecksProvenSha: SHA,
          integrationChecksProven: [passed(E2E), passed(DB)],
        })
    }
    const listed = async () => (await listRepositories(deps())).repositories[0]

    it('are saved as typed, and the answer names each as not proven', async () => {
      const answer = await saveRepository(deps(), 'paulo/app', {
        integrationChecks: [E2E, { name: 'db', command: ' pnpm test:db ' }],
      })

      expect(answer).toEqual({
        fullName: 'Paulo/App',
        unprovenChecks: [],
        unprovenIntegrationChecks: ['e2e', 'db'],
      })
      const [row] = await getDb().select().from(repository)
      expect(row).toMatchObject({
        integrationChecks: [E2E, DB],
        integrationChecksProvenSha: null,
        integrationChecksProven: [],
        checks: null,
      })
      expect(await listed()).toMatchObject({
        integrationChecks: [E2E, DB],
        integrationChecksProvenSha: null,
        unprovenIntegrationChecks: ['e2e', 'db'],
        integrationChecksProof: null,
      })
    })

    it('lose the proof of the one the owner changed, and keep the others', async () => {
      await proven()

      const answer = await saveRepository(deps(), 'paulo/app', {
        integrationChecks: [E2E, { ...DB, command: 'pnpm test:db --all' }],
      })

      expect(answer).toMatchObject({ unprovenChecks: ['lint'], unprovenIntegrationChecks: ['db'] })
      const [row] = await getDb().select().from(repository)
      expect(row.integrationChecksProvenSha).toBe(SHA)
      expect(row.integrationChecksProven.map((c) => c.name)).toEqual(['e2e'])
    })

    it('keep their proof through a save that says nothing about them', async () => {
      await proven()

      const answer = await saveRepository(deps(), 'paulo/app', { checks: [LINT] })

      expect(answer.unprovenIntegrationChecks).toEqual([])
      const [row] = await getDb().select().from(repository)
      expect(row).toMatchObject({ integrationChecks: [E2E, DB], integrationChecksProvenSha: SHA })
      expect(await listed()).toMatchObject({ unprovenIntegrationChecks: [] })
    })

    it('forget the proof when the owner clears them', async () => {
      await proven()

      const answer = await saveRepository(deps(), 'paulo/app', { integrationChecks: [] })

      expect(answer.unprovenIntegrationChecks).toEqual([])
      const [row] = await getDb().select().from(repository)
      expect(row).toMatchObject({
        integrationChecks: [],
        integrationChecksProvenSha: null,
        integrationChecksProven: [],
        checks: [LINT],
      })
    })

    it('are refused with two of the same name, as checks are', async () => {
      await expect(
        saveRepository(deps(), 'paulo/app', { integrationChecks: [E2E, { ...E2E, command: 'x' }] }),
      ).rejects.toThrow(/two checks are named "e2e"/)
      await expect(
        saveRepository(deps(), 'paulo/app', {
          integrationChecks: [{ name: 'Not A Name', command: 'x' }],
        }),
      ).rejects.toThrow(/is not a check name/)
    })
  })

  it('does not prepare a repository that stays disabled', async () => {
    await saveRepository(deps(), 'paulo/app', { checks: [{ name: 'unit', command: 'pnpm test' }] })
    expect(created()).toEqual([])
  })

  it('refuses to enable a repository whose branches cannot be prepared, and saves nothing', async () => {
    await expect(
      saveRepository(deps(), 'paulo/app', { enabled: true, baseBranch: 'main' }),
    ).rejects.toThrow(/could not be prepared.*only a release reaches/)
    expect(await getDb().select().from(repository)).toEqual([])
    expect(created()).toEqual([])
  })

  it('saves the branch the work starts from, shows it, and goes back to the default with null', async () => {
    await enable()
    await saveRepository(deps(), 'paulo/app', { baseBranch: 'develop' })
    let [row] = await getDb().select().from(repository)
    expect(row.baseBranch).toBe('develop')
    const view = await listRepositories(deps())
    expect(view.repositories.find((r) => r.fullName === 'Paulo/App')?.baseBranch).toBe('develop')

    await saveRepository(deps(), 'paulo/app', { baseBranch: null })
    ;[row] = await getDb().select().from(repository)
    expect(row.baseBranch).toBeNull()
  })

  it('leaves the branch alone when a patch does not mention it', async () => {
    await enable()
    await saveRepository(deps(), 'paulo/app', { baseBranch: 'develop' })
    await saveRepository(deps(), 'paulo/app', { harness: 'codex' })
    const [row] = await getDb().select().from(repository)
    expect(row.baseBranch).toBe('develop')
  })

  it('saves the release branch, prepares the repository from it, and clears it with null', async () => {
    repo().defaultBranch = 'develop'
    repo().heads.set('develop', 'd'.repeat(40))
    repo().heads.set('main', 'e'.repeat(40))
    await expect(saveRepository(deps(), 'paulo/app', { enabled: true })).rejects.toThrow(
      /default branch is develop.*name another release branch/,
    )

    await saveRepository(deps(), 'paulo/app', { enabled: true, releaseBranch: 'main' })
    const [row] = await getDb().select().from(repository)
    expect(row.releaseBranch).toBe('main')
    expect(repo().heads.get('workspace')).toBe('e'.repeat(40))
    const view = await listRepositories(deps())
    expect(view.repositories.find((r) => r.fullName === 'Paulo/App')?.releaseBranch).toBe('main')

    // Going back to the default branch is refused while the default branch is develop, and nothing changes.
    await expect(saveRepository(deps(), 'paulo/app', { releaseBranch: null })).rejects.toThrow(
      /name another release branch/,
    )
    expect((await getDb().select().from(repository))[0].releaseBranch).toBe('main')
  })

  it('saves whether the agent may ask questions, which is on until the owner turns it off', async () => {
    await enable()
    const asks = async () =>
      (await listRepositories(deps())).repositories.find((r) => r.fullName === 'Paulo/App')
        ?.askQuestions
    expect(await asks()).toBe(true)

    await saveRepository(deps(), 'paulo/app', { askQuestions: false })
    expect((await getDb().select().from(repository))[0].askQuestions).toBe(false)
    expect(await asks()).toBe(false)

    await saveRepository(deps(), 'paulo/app', { harness: 'codex' })
    expect(await asks()).toBe(false)

    await saveRepository(deps(), 'paulo/app', { askQuestions: true })
    expect(await asks()).toBe(true)
  })

  it('refuses a branch name git would not take', async () => {
    await enable()
    await expect(saveRepository(deps(), 'paulo/app', { baseBranch: '-x' })).rejects.toThrow(
      '"-x" is not a branch name',
    )
  })

  it('refuses what the factory could not use', async () => {
    await enable()
    const bad = (patch: Parameters<typeof saveRepository>[2]) =>
      saveRepository(deps(), 'paulo/app', patch)
    await expect(bad({ egress: ['not a domain'] })).rejects.toThrow(
      '"not a domain" is not a domain name',
    )
    await expect(bad({ egress: ['localhost'] })).rejects.toThrow(/not a domain name/)
    await expect(bad({ harness: 'gpt' })).rejects.toThrow(
      'unknown agent "gpt" (known: claude-code, codex)',
    )
    await expect(bad({ checks: [{ name: 'Bad Name', command: 'x' }] })).rejects.toThrow(
      /not a check name/,
    )
    await expect(bad({ checks: [{ name: 'a', command: '' }] })).rejects.toThrow(/one line/)
    await expect(bad({ checks: [{ name: 'a', command: 'x\ny' }] })).rejects.toThrow(/one line/)
    await expect(
      bad({
        checks: [
          { name: 'a', command: 'x' },
          { name: 'a', command: 'y' },
        ],
      }),
    ).rejects.toThrow('two checks are named "a"')
    await expect(
      bad({ checks: Array.from({ length: 9 }, (_, i) => ({ name: `c${i}`, command: 'x' })) }),
    ).rejects.toThrow('at most 8 checks')
    await expect(
      bad({ egress: Array.from({ length: 21 }, (_, i) => `a${i}.com`) }),
    ).rejects.toThrow('at most 20 domains')
  })
})

describe('starting an existing issue', () => {
  it('adds only the factory label with a token for the enabled repository', async () => {
    await enable()
    const work = deps()
    const addLabels = vi.fn(issues.addLabels)
    work.issues = { ...issues, addLabels }
    expect(await startIssue(work, 'paulo/app', 14)).toBe('Paulo/App')
    expect(world.tokens.at(-1)).toBe('Paulo/App')
    expect(world.labels).toEqual(['factory', 'needs-approval'])
    expect(addLabels).toHaveBeenCalledExactlyOnceWith('Paulo/App', 't', 14, ['factory'])
    expect(world.created).toEqual([])
  })

  it('refuses a disabled repository before requesting a token', async () => {
    await saveRepository(deps(), 'paulo/app', { enabled: false })
    const before = world.tokens.length
    await expect(startIssue(deps(), 'paulo/app', 14)).rejects.toThrow(/is not enabled/)
    expect(world.tokens).toHaveLength(before)
    expect(world.added).toEqual([])
  })

  it('propagates a failed label request', async () => {
    await enable()
    const work = deps()
    work.issues = {
      ...issues,
      addLabels: vi.fn().mockRejectedValue(new Error('GitHub answered 404')),
    }
    await expect(startIssue(work, 'paulo/app', 14)).rejects.toThrow('GitHub answered 404')
  })
})

describe('a job from the panel', () => {
  it('opens a labelled issue that the webhook turns into a task, and says it came from the panel', async () => {
    await enable()
    const created = await createJob(deps(), {
      repository: 'paulo/app',
      title: '  Add truncate  ',
      body: 'Write it.',
      start: true,
      harness: 'codex',
    })

    expect(created).toEqual({
      repository: 'Paulo/App',
      number: 101,
      url: 'https://github.com/Paulo/App/issues/101',
      started: true,
    })
    expect(world.labels).toEqual(['factory', 'needs-approval'])
    expect(world.created[0].issue).toMatchObject({
      title: 'Add truncate',
      labels: ['factory', 'harness:codex'],
    })
    expect(world.created[0].issue.body).toContain('Write it.')
    expect(world.created[0].issue.body).toContain('Opened from the aifactory panel')
    expect(world.tokens.at(-1)).toBe('Paulo/App')
  })

  it.each([true, false])(
    'applies the approval label at issue creation (start: %s)',
    async (start) => {
      await enable()
      await createJob(deps(), {
        repository: 'paulo/app',
        title: 'Add it',
        body: '',
        start,
        needsApproval: true,
      })
      expect(world.labels).toContain('needs-approval')
      expect(world.created[0].issue.labels).toEqual(
        start ? ['factory', 'needs-approval'] : ['needs-approval'],
      )
    },
  )

  it('says what GitHub answered when it refuses the issue, and leaves no task behind', async () => {
    await enable()
    world.failOn = 0
    const before = await getDb().select().from(task)
    await expect(
      createJob(deps(), { repository: 'paulo/app', title: 'Add it', body: '', start: true }),
    ).rejects.toThrow('GitHub answered 502 creating an issue')
    expect(world.created).toEqual([])
    expect(await getDb().select().from(task)).toEqual(before)
  })

  it('opens an issue without the label when it should wait, and creates no label for it', async () => {
    await enable()
    await createJob(deps(), { repository: 'paulo/app', title: 'Later', body: '', start: false })
    expect(world.created[0].issue.labels).toEqual([])
    expect(world.labels).toEqual([])
  })

  it('refuses a repository that is not enabled, a bad title, a huge description and an unknown agent', async () => {
    const job = (over: object) => ({
      repository: 'paulo/app',
      title: 't',
      body: '',
      start: true,
      ...over,
    })
    await expect(createJob(deps(), job({}))).rejects.toThrow(/is not enabled/)
    await enable()
    await expect(createJob(deps(), job({ title: '   ' }))).rejects.toThrow('1 to 200 characters')
    await expect(createJob(deps(), job({ title: 'x'.repeat(201) }))).rejects.toThrow(
      '1 to 200 characters',
    )
    await expect(createJob(deps(), job({ body: 'x'.repeat(10_001) }))).rejects.toThrow('10,000')
    await expect(createJob(deps(), job({ reviewer: 'nope' }))).rejects.toThrow(/unknown reviewer/)
    expect(world.created).toEqual([])
  })
})

describe('plans', () => {
  const ready = async (items = 3) => {
    await enable()
    const { planId } = await createPlan(deps(), {
      repository: 'paulo/app',
      goal: 'Add a command line',
    })
    await getDb().update(plan).set({ status: 'ready' }).where(eq(plan.id, planId))
    await getDb()
      .insert(planItem)
      .values(
        Array.from({ length: items }, (_, i) => ({
          planId,
          position: i,
          title: `Item ${i}`,
          body: `Body ${i}`,
        })),
      )
    return planId
  }

  it('starts a plan in the same transaction that queues its job', async () => {
    await enable()
    const { planId } = await createPlan(deps(), {
      repository: 'paulo/app',
      goal: '  Add a command line  ',
    })
    expect(world.queued).toEqual([planId])
    expect(await getPlan(getDb(), planId)).toMatchObject({
      repository: 'Paulo/App',
      goal: 'Add a command line',
      status: 'planning',
      items: [],
    })
  })

  it('queues nothing when the plan cannot be saved', async () => {
    await enable()
    const broken = {
      ...deps(),
      inTransaction: async () => {
        throw new Error('queue is down')
      },
    }
    await expect(
      createPlan(broken, { repository: 'paulo/app', goal: 'Add a command line' }),
    ).rejects.toThrow('queue is down')
    expect(await getDb().select().from(plan)).toEqual([])
  })

  it('refuses a repository that is not enabled, a short goal and a long one', async () => {
    await expect(
      createPlan(deps(), { repository: 'paulo/app', goal: 'Add a command line' }),
    ).rejects.toThrow(/is not enabled/)
    await enable()
    await expect(
      createPlan(deps(), { repository: 'paulo/app', goal: 'too short' }),
    ).rejects.toThrow('at least 10')
    await expect(
      createPlan(deps(), { repository: 'paulo/app', goal: 'x'.repeat(4_001) }),
    ).rejects.toThrow('4000')
  })

  it('lists plans newest first without their items, and finds one with them in order', async () => {
    const first = await ready(2)
    const second = await ready(1)
    expect((await listPlans(getDb())).map((p) => p.id)).toEqual([second, first])
    expect((await listPlans(getDb()))[0].items).toEqual([])
    expect((await getPlan(getDb(), first))?.items.map((i) => i.title)).toEqual(['Item 0', 'Item 1'])
    expect(await getPlan(getDb(), 9_999)).toBeUndefined()
  })

  it('saves edits: titles, bodies, selection, order, new items, and removes the ones left out', async () => {
    const id = await ready(3)
    const before = (await getPlan(getDb(), id))!.items

    await savePlanItems(getDb(), id, [
      { id: before[2].id, title: 'Third, first now', body: 'b', selected: true },
      { id: before[0].id, title: 'First, edited', body: 'new body', selected: false },
      { title: 'Brand new', body: 'added', selected: true },
    ])

    const items = (await getPlan(getDb(), id))!.items
    expect(items.map((i) => [i.title, i.selected])).toEqual([
      ['Third, first now', true],
      ['First, edited', false],
      ['Brand new', true],
    ])
    expect(items.map((i) => i.position)).toEqual([0, 1, 2])
  })

  it('refuses edits to a plan still being made, to one that is missing, and to bad text', async () => {
    await enable()
    const { planId } = await createPlan(deps(), {
      repository: 'paulo/app',
      goal: 'Add a command line',
    })
    await expect(savePlanItems(getDb(), planId, [])).rejects.toThrow(/once the agent has finished/)
    await expect(savePlanItems(getDb(), 999, [])).rejects.toThrow('does not exist')
    const id = await ready(1)
    await expect(
      savePlanItems(getDb(), id, [{ title: ' ', body: '', selected: true }]),
    ).rejects.toThrow('1 to 200')
    await expect(
      savePlanItems(getDb(), id, [{ title: 't', body: 'x'.repeat(10_001), selected: true }]),
    ).rejects.toThrow('10,000')
  })

  it('creates one issue per selected item under one milestone, labelled to start at once', async () => {
    const id = await ready(3)
    const items = (await getPlan(getDb(), id))!.items
    await getDb().update(planItem).set({ selected: false }).where(eq(planItem.id, items[1].id))

    const result = await createPlanIssues(deps(), id, { start: true })

    expect(result).toEqual({ created: [101, 102], failure: null })
    expect(world.milestones).toEqual(['Plan ' + id + ': Add a command line'])
    expect(world.created.map((c) => [c.issue.title, c.issue.labels, c.issue.milestone])).toEqual([
      ['Item 0', ['factory'], 7],
      ['Item 2', ['factory'], 7],
    ])
    expect(world.created[0].issue.body).toContain(`Planned (plan ${id})`)
    expect(world.created[0].issue.body).toMatch(/<!-- aifactory:request:plan:\d+:\d+ -->$/)
    const after = (await getPlan(getDb(), id))!
    expect(after.status).toBe('created')
    expect(after.milestoneNumber).toBe(7)
    expect(after.items.map((i) => [i.issueNumber, i.started])).toEqual([
      [101, true],
      [null, false],
      [102, true],
    ])
  })

  it('creates the issues without the label when asked to wait, and starts one later', async () => {
    const id = await ready(2)
    await createPlanIssues(deps(), id, { start: false })
    expect(world.created.map((c) => c.issue.labels)).toEqual([[], []])
    expect(world.labels).toEqual([])
    const [first] = (await getPlan(getDb(), id))!.items

    await startPlanItem(deps(), id, first.id)

    expect(world.added).toEqual([{ issue: 101, labels: ['factory'] }])
    expect((await getPlan(getDb(), id))!.items[0].started).toBe(true)
    await expect(startPlanItem(deps(), id, first.id)).rejects.toThrow('already started')
  })

  it('creates one issue when two calls for a plan arrive at once (#884)', async () => {
    const id = await ready(1)
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    let entered!: () => void
    const inside = new Promise<void>((resolve) => (entered = resolve))
    const held: WorkDeps = {
      ...deps(),
      issues: {
        ...issues,
        async createIssue(repo, token, issue) {
          entered()
          await gate
          return issues.createIssue(repo, token, issue)
        },
      },
    }

    const first = createPlanIssues(held, id, { start: true })
    await inside
    const second = createPlanIssues(deps(), id, { start: true })
    await new Promise((resolve) => setTimeout(resolve, 100))
    open()

    expect(await first).toEqual({ created: [101], failure: null })
    await expect(second).rejects.toThrow('no selected item is waiting')
    expect(world.created).toHaveLength(1)
    expect(world.milestones).toHaveLength(1)
    expect((await getPlan(getDb(), id))!.items.map((i) => i.issueNumber)).toEqual([101])
  })

  it('stops at an item GitHub refuses, keeps the issues already made, and carries on next time', async () => {
    const id = await ready(3)
    world.failOn = 1

    const first = await createPlanIssues(deps(), id, { start: true })

    expect(first).toEqual({ created: [101], failure: 'GitHub answered 502 creating an issue' })
    expect((await getPlan(getDb(), id))!.status).toBe('ready')
    world.failOn = undefined

    // A 502 may have opened the issue. First wait for the write to settle, then check GitHub.
    const retry = { ...deps(), recovery: { botUserId: 42, listIssuesSince: async () => [] } }
    expect((await createPlanIssues(retry, id, { start: true })).failure).toMatch(/unconfirmed/)
    await getDb()
      .update(planItem)
      .set({ filingAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(planItem.position, 1))
    const second = await createPlanIssues(retry, id, { start: true })

    expect(second.created).toEqual([102, 103])
    expect((await getPlan(getDb(), id))!.status).toBe('created')
    expect(world.milestones).toHaveLength(1)
  })

  it('refuses when nothing is waiting, the plan is not ready, or the item cannot be started', async () => {
    const id = await ready(1)
    await createPlanIssues(deps(), id, { start: true })
    await expect(createPlanIssues(deps(), id, { start: true })).rejects.toThrow(
      'no selected item is waiting',
    )
    await expect(createPlanIssues(deps(), 999, { start: true })).rejects.toThrow('does not exist')
    await expect(startPlanItem(deps(), id, 9_999)).rejects.toThrow('does not exist')

    const waiting = (
      await createPlan(deps(), { repository: 'paulo/app', goal: 'Another goal here' })
    ).planId
    await expect(createPlanIssues(deps(), waiting, { start: true })).rejects.toThrow(
      'not ready yet',
    )

    const other = await ready(1)
    const [item] = (await getPlan(getDb(), other))!.items
    await expect(startPlanItem(deps(), other, item.id)).rejects.toThrow('not an issue yet')
  })

  it('does not touch GitHub for a repository that was switched off after the plan was made', async () => {
    const id = await ready(1)
    await saveRepository(deps(), 'paulo/app', { enabled: false })
    await expect(createPlanIssues(deps(), id, { start: true })).rejects.toThrow(/is not enabled/)
    expect(world.created).toEqual([])
    expect(ActionRefused).toBeDefined()
  })
})

it('records direct check removal and preserves later manual edits when an adjustment is undone', async () => {
  await enable()
  const name = 'paulo/app'
  await saveRepository(deps(), name, { checks: [{ name: 'test', command: 'npm test' }] })
  const row = await proposeAdjustment(getDb(), name, 'specialist', {
    action: 'propose',
    mode: 'auto',
    reason: 'Reduce retries',
    change: { costLimitUsd: 4 },
    evidence: { tasks: [], findings: [] },
  })
  await saveRepository(deps(), name, { checks: null, fixes: ['npm run format'] })
  await ownerAdjustment(getDb(), name, { action: 'undo', id: row.id })
  const [project] = await getDb().select().from(repository)
  expect(project).toMatchObject({ overlay: {}, checks: null, fixes: ['npm run format'] })
  const manual = (await getDb().select().from(overlayAdjustment)).find((r) => r.id > row.id)!
  expect(manual).toMatchObject({
    proposer: 'person',
    state: 'kept',
    change: { manual: { checks: null } },
  })
  await ownerAdjustment(getDb(), name, { action: 'undo', id: manual.id })
  expect((await getDb().select().from(repository))[0]).toMatchObject({
    checks: [{ name: 'test', command: 'npm test' }],
    fixes: [],
  })
})

it('lets direct saves override active fixes and time limits and rejects an earlier trial', async () => {
  await enable()
  const db = getDb(),
    name = 'paulo/app'
  const proposal = {
    action: 'propose' as const,
    mode: 'auto' as const,
    reason: 'test',
    evidence: { tasks: [], findings: [] },
    change: { fixes: ['npm run fix'], runLimitMinutes: 100 },
  }
  const trial = await proposeAdjustment(db, name, 'specialist', { ...proposal, mode: 'trial' })
  const applied = await proposeAdjustment(db, name, 'specialist', proposal)
  await saveRepository(deps(), name, { fixes: [], runLimitMinutes: 70 })
  const config = await loadRepoConfig(db, name)
  expect(config.fixes ?? []).toEqual([])
  expect(config.runLimitMs).toBe(70 * 60000)
  await expect(ownerAdjustment(db, name, { action: 'undo', id: applied.id })).rejects.toThrow()
  await expect(ownerAdjustment(db, name, { action: 'apply', id: trial.id })).rejects.toThrow(
    /stale/i,
  )
  expect((await loadRepoConfig(db, name)).runLimitMs).toBe(70 * 60000)
})
it('rejects a trial after a direct edit even when the stored overlay never changed', async () => {
  await enable()
  const db = getDb(),
    name = 'paulo/app'
  const trial = await proposeAdjustment(db, name, 'specialist', {
    action: 'propose',
    mode: 'trial',
    reason: 'test',
    evidence: { tasks: [], findings: [] },
    change: { fixes: ['npm run fix'] },
  })
  await saveRepository(deps(), name, { fixes: ['npm run owner'] })
  await expect(ownerAdjustment(db, name, { action: 'apply', id: trial.id })).rejects.toThrow(
    /stale/i,
  )
})
it('keeps an owner override when undoing the remaining fields of a mixed adjustment', async () => {
  await enable()
  const db = getDb(),
    name = 'paulo/app'
  const row = await proposeAdjustment(db, name, 'specialist', {
    action: 'propose',
    mode: 'auto',
    reason: 'test',
    evidence: { tasks: [], findings: [] },
    change: { fixes: ['npm run fix'], costLimitUsd: 3 },
  })
  expect(
    (await listRepositories(deps())).repositories.find((r) => r.fullName === 'Paulo/App')?.fixes,
  ).toEqual(['npm run fix'])
  await saveRepository(deps(), name, { fixes: ['npm run owner'] })
  await ownerAdjustment(db, name, { action: 'undo', id: row.id })
  expect((await loadRepoConfig(db, name)).fixes).toEqual(['npm run owner'])
  expect((await loadRepoConfig(db, name)).overlay).toBeUndefined()
})

it('does not undo a fresh override that reuses a fix retired by the owner', async () => {
  await enable()
  const db = getDb(),
    name = 'paulo/app'
  const apply = (change: Record<string, unknown>) =>
    proposeAdjustment(db, name, 'specialist', {
      action: 'propose',
      mode: 'auto',
      reason: 'test',
      evidence: { tasks: [], findings: [] },
      change,
    })
  const fixes = ['npm run fix']
  const first = await apply({ fixes, costLimitUsd: 3 })
  await saveRepository(deps(), name, { fixes: ['npm run owner'] })
  const later = await apply({ fixes })
  expect(later.state).toBe('applied')
  await ownerAdjustment(db, name, { action: 'undo', id: first.id })
  expect((await loadRepoConfig(db, name)).fixes).toEqual(fixes)
  await ownerAdjustment(db, name, { action: 'undo', id: later.id })
  expect((await loadRepoConfig(db, name)).fixes).toEqual(['npm run owner'])
})

it.each([
  { fixes: ['npm run fix'] },
  { checks: [{ name: 'lint', command: 'npm run lint' }] },
  { egress: ['cdn.example.org'] },
  { runLimitMinutes: 80 },
])('refuses an old manual undo when later owner edits reuse %j', async (first) => {
  await enable()
  const name = 'paulo/app'
  await saveRepository(deps(), name, first)
  const [row] = await getDb().select().from(overlayAdjustment)
  await saveRepository(deps(), name, { fixes: [], checks: null, egress: [], runLimitMinutes: null })
  await saveRepository(deps(), name, first)
  await expect(ownerAdjustment(getDb(), name, { action: 'undo', id: row.id })).rejects.toThrow(
    /conflict/i,
  )
  expect((await getDb().select().from(repository))[0]).toMatchObject(first)
})
