import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

import { retryableFailure } from '../../shared/panel'
import { FACTORY_REPOSITORY, heldForReview } from '../evals/cases'
import { GET } from '../routes/panel/codex/login'

import {
  attachesGithubCredential,
  CREDENTIAL_RENEWAL_MS,
  githubEgress,
  githubGate,
  withoutGithubCredential,
} from './credential-renewal'
import { FakeBackend, FakeSandbox } from './fake-sandbox'
import { codexHarness } from './harness-codex'
import { LocalBackend } from '../../test/local-backend'
import { CONFLICT_NOTE_OPENING } from './merge-base'
import { NO_CHANGE } from './failure-reasons'
import { budgetsOf, finishedDelivery, heldFor, Run } from './run'
import { Asked, MAX_CHECK_REWORKS, StageFailure } from './run-support'
import { Preparation } from './sandbox-prepared'
import type { EgressRule } from './sandbox'
import { setting } from '../db/schema'
import type { PassCall } from './live-conversation'
import type { CodingHarness, HarnessResult } from './harness'
import type { AgentEvent } from './transcript'
import { TrustGuardUnreached } from '../agents/hooks/tool-guard'

const enterMerge = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./merge-task', async (original) => ({
  ...(await original<typeof import('./merge-task')>()),
  enterMerge,
}))

const stages = vi.hoisted(() => ({
  entered: [] as { stage: string; detail?: object; patch?: object }[],
  guarded: [] as { role: string; counts: object }[],
  pushed: [] as { from: string; sha: string }[],
}))
vi.mock('./stages', async (original) => ({
  ...(await original<typeof import('./stages')>()),
  enterRunStage: async (
    _db: unknown,
    _task: number,
    stage: string,
    detail?: object,
    patch?: object,
  ) => void stages.entered.push({ stage, detail, ...(patch ? { patch } : {}) }),
  addToolGuardCounts: async (_db: unknown, _task: number, role: string, counts: object) =>
    void stages.guarded.push({ role, counts }),
  notePushed: async (_db: unknown, _task: number, pushed: { from: string; sha: string }) =>
    void stages.pushed.push(pushed),
}))

const NOW = 1_800_000_000_000
const jwt = (claims: object) =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
const access = (hours: number) => jwt({ exp: NOW / 1000 + hours * 3600, n: hours })
const INSTALLED = access(66)

const line = (event: object) => JSON.stringify(event)
const REFUSED = line({
  type: 'turn.failed',
  error: { message: 'HTTP 401 "code": "token_expired"' },
})
const DONE = [
  line({ type: 'item.completed', item: { type: 'agent_message', text: 'APPROVE' } }),
  line({ type: 'turn.completed' }),
].join('\n')

let home: string
const saved = process.env.FACTORY_CODEX_HOME
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'run-codex-'))
  writeFileSync(
    join(home, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: jwt({ email: 'a@b.c' }),
        access_token: INSTALLED,
        refresh_token: 'refresh-real',
        account_id: 'acct',
      },
    }),
    { mode: 0o600 },
  )
  process.env.FACTORY_CODEX_HOME = home
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (saved === undefined) delete process.env.FACTORY_CODEX_HOME
  else process.env.FACTORY_CODEX_HOME = saved
})

const refreshing = (token: string | undefined) =>
  (async () =>
    token
      ? new Response(
          JSON.stringify({ access_token: token, refresh_token: 'rotated', expires_in: 864_000 }),
        )
      : new Response('{"error":"invalid_grant"}', { status: 400 })) as unknown as typeof fetch

/** These fixtures bypass the constructor and the checkout that normally populate the skill catalog. */
function runWithBuiltinSkills() {
  const run = Object.create(Run.prototype) as Record<string, unknown>
  run.checkoutSkills = []
  return run
}

/** A Run with only what `settle` touches, so the real settle runs against a real Codex harness. */
function reviewerRun(answers: string[], fetchLike: typeof fetch, settings: string[] = []) {
  const sandbox = new FakeSandbox((command) =>
    command.includes(' exec ') ? { stdout: answers.shift() ?? DONE } : {},
  )
  const rules: EgressRule[] = [
    githubEgress('github-1'),
    { domain: 'chatgpt.com', headers: { authorization: `Bearer ${INSTALLED}` } },
  ]
  const updates: EgressRule[][] = []
  const rows: unknown[] = []
  const chain: Record<string, unknown> = {
    values: (row: unknown) => {
      rows.push(row)
      return Object.assign(Promise.resolve(), { returning: async () => [{ id: 1 }] })
    },
    set: () => chain,
    where: async () => undefined,
  }
  const state = { current: 'review' }
  const run = runWithBuiltinSkills()
  const c = {
    deps: {
      db: {
        insert: () => chain,
        update: () => chain,
        select: () => ({
          from: () => ({
            where: async () => (settings.length ? [{ value: settings.shift() }] : []),
          }),
        }),
      },
      github: { installationToken: async () => ({ token: 'github-2' }) },
    },
    row: { repository: 'o/r' },
    taskId: 1,
    state,
    token: 'github-1',
  }
  run.c = c
  run.cost = 0
  run.spec = { egress: rules }
  // The run's own wrapper, so a renewal of the GitHub token and a Codex one share the firewall as they do live.
  run.sandbox = (
    Run as unknown as {
      withCredentials: (c: unknown, s: unknown, e: EgressRule[]) => unknown
    }
  ).withCredentials(
    c,
    {
      backend: sandbox.backend,
      stop: async () => {},
      updateEgress: async (next: EgressRule[]) => void updates.push([...next]),
    },
    rules,
  )
  run.transcript = { sink: () => () => {}, drain: async () => {}, flush: async () => {} }
  const reviewer = codexHarness(
    { kind: 'subscription', home },
    { fetch: fetchLike, now: () => NOW },
  )
  const settle = () =>
    (
      run as unknown as {
        settle: (
          who: typeof reviewer,
          role: 'reviewer',
          attempt: number,
          call: PassCall,
        ) => Promise<{ ok: boolean; summary: string }>
      }
    ).settle(reviewer, 'reviewer', 1, (onEvent, _live, selection) =>
      reviewer.run(sandbox.backend, {
        prompt: 'P',
        cwd: '/work/repo',
        timeoutMs: 5,
        onEvent,
        ...selection,
      }),
    )
  const online = (step: () => Promise<void>) =>
    (run as unknown as { online: (s: () => Promise<void>) => Promise<void> }).online(step)
  return { settle, rules, c, updates, rows, state, sandbox, online }
}

const panel = async () =>
  (await (GET.handler as (c: unknown) => Promise<unknown>)({})) as {
    account: { connected: boolean; problem?: string }
  }

describe('a reviewer pass the provider refused with a 401', () => {
  it('renews the login, gives the firewall the new token, runs again and stays in its stage', async () => {
    const renewed = access(240)
    const { settle, rules, updates, state, sandbox } = reviewerRun([REFUSED], refreshing(renewed))
    const uploads = vi.spyOn(sandbox.backend, 'uploadFile')

    const result = await settle()

    expect(result).toMatchObject({ ok: true, summary: 'APPROVE' })
    expect(rules[1]!.headers!.authorization).toBe(`Bearer ${renewed}`)
    expect(updates).toHaveLength(1)
    expect(sandbox.backend.commands.filter((c) => c.includes(' exec '))).toHaveLength(2)
    const reviewerSkill = '/tmp/factory-codex-skills/reviewer/SKILL.md'
    expect(uploads.mock.calls.filter(([path]) => path === reviewerSkill)).toHaveLength(2)
    expect(state.current).toBe('review')
    expect((await panel()).account.connected).toBe(true)
  })

  it('rechecks reviewer settings when relaunching after a login renewal', async () => {
    const initial = { version: 1, sources: [], assignments: {} }
    const disabled = { ...initial, version: 2, assignments: { 'o/r': { 'factory/reviewer': [] } } }
    const { settle, sandbox, rows } = reviewerRun([REFUSED], refreshing(access(240)), [
      JSON.stringify(initial),
      JSON.stringify(disabled),
    ])
    const uploads = vi.spyOn(sandbox.backend, 'uploadFile')
    expect(await settle()).toMatchObject({ ok: true })
    expect(uploads.mock.calls.filter(([path]) => path.endsWith('/reviewer/SKILL.md'))).toHaveLength(
      1,
    )
    expect(rows).toContainEqual(expect.objectContaining({ skills: [] }))
  })

  it('ends as an environment failure that retries, naming the Codex login, when the renewal fails', async () => {
    const { settle } = reviewerRun([REFUSED], refreshing(undefined))

    const error = await settle().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(StageFailure)
    expect((error as Error).message).toMatch(/Codex login was refused and could not be renewed/)
    expect(retryableFailure({ error: (error as Error).message })).toBe('environment')
  })

  it('says the login was refused in the panel after a refused pass whose renewal fails', async () => {
    const { settle } = reviewerRun([REFUSED], refreshing(undefined))
    await settle().catch(() => {})
    const { account } = await panel()
    expect(account.connected).toBe(false)
    expect(account.problem).toMatch(/refused/)
  })

  it('marks the renewed token refused when the second pass is refused too, without renewing again', async () => {
    const { settle, sandbox } = reviewerRun([REFUSED, REFUSED], refreshing(access(240)))

    const error = await settle().catch((e: unknown) => e)

    expect((error as Error).message).toMatch(/refused again/)
    expect(retryableFailure({ error: (error as Error).message })).toBe('environment')
    expect(sandbox.backend.commands.filter((c) => c.includes(' exec '))).toHaveLength(2)
    const { account } = await panel()
    expect(account.connected).toBe(false)
    expect(account.problem).toMatch(/refused/)
  })

  it('keeps the renewed GitHub token when the Codex token is replaced later', async () => {
    vi.useFakeTimers()
    try {
      const renewed = access(240)
      const { settle, c, rules } = reviewerRun([REFUSED], refreshing(renewed))
      await vi.advanceTimersByTimeAsync(CREDENTIAL_RENEWAL_MS)
      expect(c.token).toBe('github-2')

      await settle()

      expect(rules).toEqual([
        githubEgress('github-2'),
        { domain: 'chatgpt.com', headers: { authorization: `Bearer ${renewed}` } },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds no GitHub credential on the firewall during the pass, and attaches the renewed one only for a git step', async () => {
    vi.useFakeTimers()
    try {
      const renewed = access(240)
      const { settle, updates, online } = reviewerRun([REFUSED], refreshing(renewed))
      await vi.advanceTimersByTimeAsync(CREDENTIAL_RENEWAL_MS)

      await settle()

      const codex = { domain: 'chatgpt.com', headers: { authorization: `Bearer ${renewed}` } }
      expect(updates.at(-1)).toEqual([{ domain: 'github.com' }, codex])
      expect(updates.some(attachesGithubCredential)).toBe(false)

      let during: EgressRule[] | undefined
      await online(async () => {
        during = updates.at(-1)
      })
      expect(during).toEqual([githubEgress('github-2'), codex])
      expect(updates.at(-1)).toEqual([{ domain: 'github.com' }, codex])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('approved work the factory holds for its owner', () => {
  it('names the evaluation for agent configuration and the reading for a quality gate', () => {
    const held = heldFor(['src/server/factory/review.ts'], ['quality/crap-baseline.json'])
    expect(held?.cause).toBe('agent_configuration')
    expect(held?.reason).toContain(
      '`pnpm evals:check` against the recorded baseline for the agent configuration (src/server/factory/review.ts)',
    )
    expect(held?.reason).toContain(
      'read the change to the quality gates (quality/crap-baseline.json)',
    )
  })

  it('asks for no evaluation when only a gate changed', () => {
    const held = heldFor([], ['stryker.config.json'])
    expect(held?.reason).not.toContain('evals:check')
    expect(held?.reason).toContain('stryker.config.json')
  })

  it('hands over a change to a script the CI runs for a reading (#831)', () => {
    const held = heldFor(
      [],
      heldForReview(FACTORY_REPOSITORY, ['package.json'], undefined, [
        { manifest: 'package.json', scripts: ['mutation'] },
      ]),
    )
    expect(held?.cause).toBe('agent_configuration')
    expect(held?.reason).toContain(
      'read the change to the quality gates (package.json ("mutation" scripts))',
    )
    expect(heldFor([], heldForReview(FACTORY_REPOSITORY, ['package.json']))).toBeUndefined()
  })

  it('holds nothing when neither changed', () => {
    expect(heldFor([], [])).toBeUndefined()
  })
})

describe('the install before the builder', () => {
  class Stop extends Error {}
  const PLAN = JSON.stringify({
    acceptance: [{ id: 'A1', statement: 'it works', evidence: 'a.test.ts' }],
    files: [{ path: 'a.ts', why: 'x' }],
    order: [],
    risks: [],
    proof: [],
    outOfScope: [],
  })

  /**
   * A Run with the real `start`, `planChange`, `firstPass` and `buildInput`; only the database, the transcript
   * and the stop after the first pass are faked. The builder records what it was told and how many installs had run.
   */
  function starting(
    checks: { name: string; command: string }[],
    install: { exitCode?: number },
    opts: { planFirst?: boolean; resuming?: object; dirtyAfterInstall?: boolean } = {},
  ) {
    const head = { sha: '' }
    const backend: FakeBackend = new FakeBackend((command) => {
      if (command.endsWith('rev-parse HEAD')) return { stdout: head.sha }
      if (command.endsWith('status --porcelain')) {
        const installed = backend.commands.some((c) => c.endsWith('&& pnpm install'))
        const restored = backend.commands.some((c) => c.includes('restore --staged'))
        return {
          stdout: opts.dirtyAfterInstall && installed && !restored ? ' M pnpm-lock.yaml\n' : '',
        }
      }
      return command.endsWith('&& pnpm install')
        ? { ...install, stderr: 'tarball missing' }
        : undefined
    })
    const calls: { how: string; installs: number; restoresBefore: number; prompt: string }[] = []
    const installs = () => backend.commands.filter((c) => c.endsWith('&& pnpm install')).length
    const restores = () => backend.commands.filter((c) => c.includes('restore --staged')).length
    const answer = (how: string, prompt: string) => {
      calls.push({ how, installs: installs(), restoresBefore: restores(), prompt })
      return Promise.resolve({ ok: true, summary: `${PLAN}`, sessionId: 's1' })
    }
    const builder = {
      name: 'fake-builder',
      run: (_b: unknown, o: { prompt: string }) => answer('run', o.prompt),
      resume: (_b: unknown, _s: string, o: { prompt: string }) => answer('resume', o.prompt),
    }
    const chain = {
      values: () => Object.assign(Promise.resolve(), { returning: async () => [{ id: 1 }] }),
      set: () => ({ where: async () => {} }),
    }
    const db = {
      insert: () => chain,
      update: () => chain,
      select: () => ({
        from: (table: unknown) =>
          table === setting
            ? { where: async () => [] }
            : { where: () => ({ orderBy: async () => [] }) },
      }),
      transaction: async () => {},
    }
    const run = runWithBuiltinSkills()
    run.c = {
      taskId: 1,
      deps: { checks, sandbox: {}, db, planFirst: opts.planFirst },
      repo: {},
      row: { repository: 'o/r', issueNumber: 7 },
      issue: { title: 'T', body: 'B' },
      branch: 'factory/7',
      state: { current: 'start' },
      resuming: opts.resuming,
    }
    run.restored = opts.resuming !== undefined
    run.builder = builder
    run.sandbox = { backend }
    run.repoDir = '/work/repo'
    run.baseSha = 'a'.repeat(40)
    run.startedAt = Date.now()
    run.sessionStartedAt = Date.now()
    run.cost = 0
    run.transcript = { sink: () => () => {}, drain: async () => {}, flush: async () => {} }
    run.storedPlan = async () => undefined
    run.failUnfinished = async () => {
      throw new Stop()
    }
    run.keepLearned = async () => {
      throw new Stop()
    }
    const start = () => (run as unknown as { start: () => Promise<unknown> }).start()
    return { start, backend, calls, run, head }
  }

  const checks = [
    { name: 'install', command: 'pnpm install' },
    { name: 'test', command: 'pnpm test' },
  ]

  it('runs the install in the checkout once, before the builder is called, and not again for the session', async () => {
    const { start, backend, calls } = starting(checks, {})
    await expect(start()).rejects.toBeInstanceOf(Stop)
    expect(backend.commands.filter((c) => c.includes('pnpm install'))).toEqual([
      'cd /work/repo && pnpm install',
    ])
    expect(calls.map((c) => [c.how, c.installs])).toEqual([
      ['run', 1],
      ['resume', 1],
    ])
    expect(calls[0]!.prompt).not.toContain('before your pass to install')
    // The factory's own clean is the checks' business, never the preparation's.
    expect(backend.commands.some((c) => c.includes('git clean'))).toBe(false)
  })

  it('tells the builder a failed install, in the prompt it is called with, and goes on', async () => {
    const { start, calls } = starting(checks, { exitCode: 1 })
    await expect(start()).rejects.toBeInstanceOf(Stop)
    expect(calls.map((c) => c.how)).toEqual(['run', 'resume'])
    expect(calls[0]!.prompt).toContain('before your pass to install')
    expect(calls[0]!.prompt).toContain('tarball missing')
  })

  it('gives the failure to a builder that is not planned first', async () => {
    const { start, calls } = starting(checks, { exitCode: 1 }, { planFirst: false })
    await expect(start()).rejects.toBeInstanceOf(Stop)
    expect(calls.map((c) => c.how)).toEqual(['run'])
    expect(calls[0]!.prompt).toContain('tarball missing')
  })

  it('does not install again a session resumed from a snapshot, whose checkout may hold uncommitted work', async () => {
    const resuming = { sessionId: 's0', attempt: 2, body: 'q', answer: 'a', answeredBy: 'x' }
    const { start, backend, calls } = starting(checks, { exitCode: 1 }, { resuming })
    await expect(start()).rejects.toBeInstanceOf(Stop)
    expect(calls.map((c) => [c.how, c.installs])).toEqual([['resume', 0]])
    expect(calls[0]!.prompt).not.toContain('before your pass to install')
    expect(backend.commands.some((c) => c.includes('restore') || c.includes('clean'))).toBe(false)
  })

  it('puts back what the install changed in the checkout before the builder is called', async () => {
    const { start, backend, calls } = starting(checks, {}, { dirtyAfterInstall: true })
    await expect(start()).rejects.toBeInstanceOf(Stop)
    const at = (needle: string) => backend.commands.findIndex((c) => c.includes(needle))
    expect(at('git -C /work/repo restore --staged --worktree :/')).toBeGreaterThan(
      at('pnpm install'),
    )
    expect(backend.commands).toContain('git -C /work/repo clean -fdq')
    // What git ignores, the dependencies, stays: never `clean -x` here.
    expect(backend.commands.some((c) => c.includes('clean -fdxq'))).toBe(false)
    expect(calls[0]!.restoresBefore).toBe(1)
  })

  it('lets the checks clean and install on their own after the preparatory install', async () => {
    const SHA = 'a'.repeat(40)
    const { start, backend, run, head } = starting(checks, {})
    await expect(start()).rejects.toBeInstanceOf(Stop)
    const r = run as Record<string, unknown>
    r.checkRuns = async () => []
    ;(r.c as { api: unknown }).api = { createCheckRun: async () => {} }
    ;(r.c as { token: string }).token = 't'
    const sentinel = backend.commands.length
    head.sha = SHA
    await (r as unknown as { verify: (sha: string, attempt: number) => Promise<unknown> }).verify(
      SHA,
      1,
    )
    const after = backend.commands.slice(sentinel)
    const clean = after.findIndex((c) => c.includes('git -C /work/repo clean -fdxq'))
    const install = after.findIndex((c) => c.endsWith('&& pnpm install'))
    expect(clean).toBeGreaterThanOrEqual(0)
    expect(install).toBeGreaterThan(clean)
  })

  it('times the install as the last step of the preparation and logs it before the builder runs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { start, run, calls } = starting(checks, {})
    let at = 0
    run.preparation = new Preparation(1, () => (at += 100))
    const loggedBeforeBuilder: boolean[] = []
    const builder = run.builder as { run: (b: unknown, o: { prompt: string }) => Promise<unknown> }
    const inner = builder.run
    builder.run = (b, o) => {
      loggedBeforeBuilder.push(
        log.mock.calls.some(([line]) => String(line).includes('sandbox_prepared')),
      )
      return inner(b, o)
    }
    await expect(start()).rejects.toBeInstanceOf(Stop)
    const lines = log.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('sandbox_prepared'))
      .map((line) => JSON.parse(line))
    log.mockRestore()
    expect(lines).toEqual([expect.objectContaining({ taskId: 1, steps: { install: 100 } })])
    expect(loggedBeforeBuilder).toEqual([true])
    expect(calls.length).toBeGreaterThan(0)
  })

  it('runs nothing extra for a repository with no install check', async () => {
    const { start, backend, calls } = starting([{ name: 'test', command: 'pnpm test' }], {})
    await expect(start()).rejects.toBeInstanceOf(Stop)
    expect(backend.commands.some((c) => c.includes('install'))).toBe(false)
    expect(calls.length).toBeGreaterThan(0)
  })
})

describe('a run waits for a sandbox slot (#405)', () => {
  const LIMIT = new Error('you have reached the maximum number of concurrent E2B sandboxes (10)')
  const spec = { timeoutMs: 1000, cacheKey: 'o/r', egress: [{ domain: 'github.com' }] }
  const sandbox = { backend: {}, stop: async () => {} }
  type Start = (c: unknown, s: unknown, p: Preparation) => Promise<{ startedAt: number }>
  const start = Run.startSandbox as unknown as Start
  afterEach(() => vi.useRealTimers())

  /** A provider that refuses for `refusals` calls, then hands out a sandbox. */
  function provider(refusals: { n: number }) {
    const answer = async () => {
      if (refusals.n-- > 0) throw LIMIT
      return sandbox
    }
    return { name: 'fake', create: vi.fn(answer), restore: vi.fn(answer) }
  }

  it('creates a sandbox refused for longer than the default limit, and starts its clock after', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const p = provider({ n: 60 })
    const run = start({ deps: { sandbox: p }, taskId: 1 }, spec, new Preparation(1))
    await vi.advanceTimersByTimeAsync(60 * 30_000)
    const { startedAt } = await run
    expect(p.create).toHaveBeenCalledTimes(61)
    expect(startedAt).toBe(NOW + 60 * 30_000)
  })

  it('restores a resumed run the same way', async () => {
    vi.useFakeTimers()
    const p = provider({ n: 60 })
    const run = start(
      { deps: { sandbox: p }, taskId: 1, resuming: { snapshotId: 's1' } },
      spec,
      new Preparation(1),
    )
    await vi.advanceTimersByTimeAsync(60 * 30_000)
    await run
    expect(p.restore).toHaveBeenCalledTimes(61)
  })

  it('stops waiting when the job is aborted, without asking again', async () => {
    vi.useFakeTimers()
    const p = provider({ n: Infinity })
    const controller = new AbortController()
    const run = start(
      { deps: { sandbox: p }, taskId: 1, signal: controller.signal },
      spec,
      new Preparation(1),
    )
    const settled = expect(run).rejects.toBe(LIMIT)
    await vi.advanceTimersByTimeAsync(1000)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)
    await settled
    expect(p.create).toHaveBeenCalledTimes(1)
  })

  it('renews a session after a long refusal and deletes the snapshot only once restored', async () => {
    vi.useFakeTimers()
    const p = provider({ n: 60 })
    const deleteSnapshot = vi.fn(async () => {})
    const restored = { ...sandbox, updateEgress: async () => {} }
    p.restore = vi.fn(async () =>
      p.restore.mock.calls.length > 60 ? restored : Promise.reject(LIMIT),
    )
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      deps: {
        sandbox: { ...p, deleteSnapshot },
        knowledge: undefined,
        github: { installationToken: async () => ({ token: 'after-the-wait' }) },
      },
      taskId: 1,
      state: { current: 'review' },
      token: 't',
      row: { repository: 'o/r' },
    }
    run.spec = spec
    run.sessionStartedAt = 0
    run.sandbox = { snapshot: async () => 'snap' }
    const renew = (run as unknown as { renewSession: () => Promise<void> }).renewSession()
    const settled = renew.catch(() => {})
    await vi.advanceTimersByTimeAsync(59 * 30_000)
    expect(p.restore.mock.calls.length).toBeGreaterThan(50)
    expect(deleteSnapshot).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2 * 30_000)
    await settled
    expect(p.restore).toHaveBeenCalledTimes(61)
    expect(deleteSnapshot).toHaveBeenCalledWith('snap')
    // The token it held before the wait may be ending, so the restored session starts with one minted after it.
    expect((run.c as { token: string }).token).toBe('after-the-wait')
  })

  it('leaves the restored sandbox to the job and deletes the snapshot when the token mint fails (#875)', async () => {
    const deleteSnapshot = vi.fn(async () => {})
    const stop = vi.fn(async () => {})
    const restored = { backend: {}, stop, updateEgress: async () => {} }
    const old = { snapshot: async () => 'snap', stop: vi.fn(async () => {}) }
    const state: { current: string; sandbox?: { stop: () => Promise<void> } } = {
      current: 'review',
      sandbox: old,
    }
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      deps: {
        sandbox: { name: 'fake', create: vi.fn(), restore: async () => restored, deleteSnapshot },
        knowledge: undefined,
        github: {
          installationToken: async () => {
            throw new Error('mint refused')
          },
        },
      },
      taskId: 1,
      state,
      token: 't',
      row: { repository: 'o/r' },
    }
    run.spec = { ...spec, egress: [{ domain: 'github.com' }] }
    run.sessionStartedAt = 0
    run.sandbox = old
    const renew = (run as unknown as { renewSession: () => Promise<void> }).renewSession()
    await expect(renew).rejects.toThrow('mint refused')
    expect(deleteSnapshot).toHaveBeenCalledWith('snap')
    // What the job's `finally` does: it stops the sandbox the run state holds.
    await state.sandbox?.stop()
    expect(stop).toHaveBeenCalled()
    expect(old.stop).not.toHaveBeenCalled()
  })
})

describe('a question the agent asks (#875)', () => {
  /** A Run at `ask`, whose question row fails to insert when `insertFails`. */
  function asking(insertFails: boolean) {
    const deleteSnapshot = vi.fn(async () => {})
    const commentOnIssue = vi.fn(async () => 'comment-9')
    const inserted: Record<string, unknown>[] = []
    const updated: Record<string, unknown>[] = []
    const tx = {
      insert: () => ({
        values: (row: Record<string, unknown>) => ({
          returning: async () => {
            if (insertFails) throw new Error('insert failed')
            inserted.push(row)
            return [{ id: 7 }]
          },
        }),
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => void updated.push(values),
        }),
      }),
    }
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      deps: {
        sandbox: { name: 'fake', restore: vi.fn(), deleteSnapshot },
        db: { transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx) },
      },
      taskId: 1,
      row: { repository: 'o/r', issueNumber: 5 },
      api: { commentOnIssue },
      state: { current: 'build' },
      token: 't',
    }
    run.sandbox = { snapshot: async () => 'snap' }
    run.sessionId = 'session-1'
    run.builder = { name: 'claude' }
    run.repoDir = '/work/repo'
    run.baseSha = 'abc'
    run.cost = 0
    run.securitySeen = new Set<string>()
    const ask = () =>
      (run as unknown as { ask: (text: string, attempt: number) => Promise<never> }).ask(
        'Which?',
        1,
      )
    return { ask, deleteSnapshot, commentOnIssue, inserted, updated }
  }

  it('posts no question and keeps no snapshot when its row cannot be stored', async () => {
    const { ask, deleteSnapshot, commentOnIssue } = asking(true)
    await expect(ask()).rejects.toThrow('insert failed')
    expect(commentOnIssue).not.toHaveBeenCalled()
    expect(deleteSnapshot).toHaveBeenCalledWith('snap')
  })

  it('keeps the snapshot and stores the posted comment on the row when parked', async () => {
    const { ask, deleteSnapshot, commentOnIssue, inserted, updated } = asking(false)
    await expect(ask()).rejects.toBeInstanceOf(Asked)
    expect(commentOnIssue).toHaveBeenCalledOnce()
    expect(inserted[0]).toMatchObject({ snapshotId: 'snap', sessionId: 'session-1' })
    expect(updated).toEqual([{ commentId: 'comment-9' }])
    expect(deleteSnapshot).not.toHaveBeenCalled()
  })
})

describe('a run whose issue a stranger wrote on a public repository gets no knowledge base (#843)', () => {
  type Feed = (c: unknown, backend: FakeBackend) => Promise<{ dir?: string } | undefined>
  const knowledgeFeed = Run.knowledgeFeed as unknown as Feed
  const source = () => ({
    pin: vi.fn(async () => ({ repository: 'me/kb', knowledgeSha: 'k', memorySha: 'm' })),
    slice: vi.fn(async () => ({ files: [], left: [] })),
    delivered: vi.fn(async () => {}),
    keep: vi.fn(async () => {}),
    keepGaps: vi.fn(async () => {}),
  })
  const context = (over: Record<string, unknown>, knowledge = source()) => ({
    deps: { knowledge },
    taskId: 1,
    row: { repository: 'o/r' },
    ...over,
  })

  it('opens no feed, reads nothing of the base, and removes the copy a resumed disk holds', async () => {
    const backend = new FakeBackend(() => ({}))
    const kb = source()
    const feed = await knowledgeFeed(
      context({ knowledge: false, resuming: { snapshotId: 's' } }, kb),
      backend,
    )
    expect(feed).toBeUndefined()
    expect(kb.pin).not.toHaveBeenCalled()
    expect(kb.slice).not.toHaveBeenCalled()
    expect(backend.commands).toEqual(['rm -rf /tmp/knowledge'])
  })

  it('runs nothing in a new sandbox, which holds no copy', async () => {
    const backend = new FakeBackend(() => ({}))
    expect(await knowledgeFeed(context({ knowledge: false }), backend)).toBeUndefined()
    expect(backend.commands).toEqual([])
  })

  it('opens the feed for any other run', async () => {
    const kb = source()
    const feed = await knowledgeFeed(context({}, kb), new FakeBackend(() => ({})))
    expect(feed).toBeDefined()
    expect(kb.pin).toHaveBeenCalled()
  })

  it('opens none when the session is renewed either', async () => {
    const backend = new FakeBackend(() => ({}))
    const restored = { backend, stop: async () => {}, updateEgress: async () => {} }
    const kb = source()
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      deps: {
        sandbox: { name: 'fake', create: vi.fn(), restore: vi.fn(async () => restored) },
        knowledge: kb,
        github: { installationToken: async () => ({ token: 't2' }) },
      },
      taskId: 1,
      state: { current: 'review' },
      token: 't',
      row: { repository: 'o/r' },
      knowledge: false,
    }
    run.spec = { timeoutMs: 1000, cacheKey: 'o/r', egress: [{ domain: 'github.com' }] }
    run.sessionStartedAt = 0
    run.sandbox = { snapshot: async () => 'snap' }
    // No database here: the stage the renewal records last is where it stops.
    await (run as unknown as { renewSession: () => Promise<void> }).renewSession().catch(() => {})
    expect(run.feed).toBeUndefined()
    expect(kb.pin).not.toHaveBeenCalled()
    expect((run.sandbox as { backend: unknown }).backend).toBe(backend)
  })
})

describe('the push of a run', () => {
  /** A run with only what `commitAndPush` touches, on a fake sandbox wrapped as `Run.open` wraps it. */
  function pushing(
    paths: string,
    over: {
      remoteHead?: string
      known?: boolean
      refused?: boolean
      commitAuthor?: { name: string; email: string }
    } = {},
  ) {
    const log: string[] = []
    const fake = new FakeSandbox((command) => {
      log.push(command)
      if (over.refused && command.includes(' push origin ')) {
        return { exitCode: 1, stderr: 'refused' }
      }
      // The agent merged by itself: one outgoing commit, by the agent, which the commit author replaces.
      if (command.includes(' rev-list --reverse --topo-order --parents HEAD ')) {
        return { stdout: 'abc123 base000\n' }
      }
      if (command.includes(' log -1 --date=raw ')) {
        return { stdout: 'agent\x00agent@sandbox\x001 +0000\x00tree1\n' }
      }
      if (command.includes(' commit-tree ')) return { stdout: 'new1234\n' }
      if (command.includes('status --porcelain')) return { stdout: ' M src/a.ts\n' }
      if (command.includes('log --format= --name-only')) return { stdout: paths }
      if (command.includes('cat-file -e')) return { exitCode: over.known === false ? 1 : 0 }
      if (command.endsWith('rev-parse HEAD')) return { stdout: 'abc123\n' }
      return {}
    })
    const rules: EgressRule[] = [githubEgress('plain'), { domain: 'registry.npmjs.org' }]
    const asked: unknown[] = []
    const c = {
      deps: {
        db: {},
        author: { name: 'bot', email: 'bot@example.com' },
        pushRetryDelayMs: 0,
        github: {
          installationToken: async (_repo: string, options?: { workflows?: boolean }) => {
            asked.push(options)
            return { token: options?.workflows ? 'with-workflows' : 'plain' }
          },
        },
      },
      row: { repository: 'o/r' },
      repo: { egress: [], ...(over.commitAuthor ? { commitAuthor: over.commitAuthor } : {}) },
      taskId: 1,
      branch: 'factory/7',
      state: { current: 'build' },
      token: 'plain',
    }
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = c
    run.spec = { egress: rules }
    run.repoDir = '/work/repo'
    run.baseSha = 'base000'
    run.remoteHead = over.remoteHead ?? ''
    run.summary = ''
    run.mergedHeads = []
    run.sandbox = (
      Run as unknown as { withCredentials: (c: unknown, s: unknown, e: EgressRule[]) => unknown }
    ).withCredentials(
      c,
      {
        backend: fake.backend,
        stop: async () => {},
        updateEgress: async (next: EgressRule[]) => {
          fake.egressUpdates.push(next)
          fake.inForce = next
        },
      },
      rules,
    )
    fake.inForce = withoutGithubCredential(rules)
    const upload = fake.backend.uploadFile.bind(fake.backend)
    fake.backend.uploadFile = async (path: string, content: string | Buffer) => {
      log.push(`upload ${path}\n${String(content)}`)
      await upload(path, content)
    }
    const push = () =>
      (
        run as unknown as { commitAndPush: (m: string, d: object) => Promise<string> }
      ).commitAndPush('msg', {})
    const ran = (pattern: RegExp) => fake.ran.filter(({ command }) => pattern.test(command))
    return { push, asked, ran, fake, log }
  }

  describe("the repository's commit author (#1551)", () => {
    const at = (log: string[], pattern: RegExp) => log.findIndex((line) => pattern.test(line))

    it('changes nothing without one: the App alone in the identity, and no rewrite', async () => {
      const { push, log } = pushing('src/a.ts\n')
      await push()
      const identities = log.filter((line) => line.startsWith('upload /tmp/factory.gitconfig'))
      expect(identities).toEqual([
        'upload /tmp/factory.gitconfig\n[user]\n\tname = bot\n\temail = bot@example.com\n',
      ])
      expect(log.some((line) => / (rev-list --reverse|commit-tree|update-ref) /.test(line))).toBe(
        false,
      )
    })

    it('commits with it and gives it to every outgoing commit before the push', async () => {
      const { push, log } = pushing('src/a.ts\n', {
        commitAuthor: { name: 'Ana Owner', email: 'ana@example.com' },
      })
      await push()
      const identity = /^upload \/tmp\/factory\.gitconfig\n.*\[author\]\n\tname = "Ana Owner"/s
      expect(at(log, identity)).toBeGreaterThanOrEqual(0)
      expect(at(log, identity)).toBeLessThan(at(log, / commit -F /))
      const made = log.find((line) => line.includes(' commit-tree '))!
      expect(made).toContain("GIT_AUTHOR_NAME='Ana Owner'")
      expect(made).toContain("GIT_AUTHOR_EMAIL='ana@example.com'")
      expect(made).toContain('commit-tree tree1 -p base000')
      const moved = at(log, / update-ref HEAD new1234 abc123$/)
      expect(moved).toBeGreaterThan(at(log, / commit -F /))
      expect(moved).toBeLessThan(at(log, / push origin /))
      // The author is never in a file the agent reads, only in the identity file and on this command line.
      expect(log.filter((line) => line.includes('Ana Owner')).length).toBe(3)
    })
  })

  it("pushes with the run's token, without workflows, and only the push holds the credential", async () => {
    const { push, asked, ran, fake } = pushing('src/a.ts\nREADME.md\n')
    await push()
    expect(asked).toEqual([])
    const [sent] = ran(/ push origin /)
    expect(sent!.egress[0]).toEqual(githubEgress('plain'))
    for (const step of ran(/ (add|commit|log|diff) /)) {
      expect(attachesGithubCredential(step.egress)).toBe(false)
    }
    expect(attachesGithubCredential(fake.inForce)).toBe(false)
  })

  it('runs every command but the push itself with the credential off', async () => {
    const { push, fake } = pushing('src/a.ts\n')
    await push()
    const pushed = fake.ran.filter(({ command }) => / push origin /.test(command))
    expect(pushed).toHaveLength(1)
    for (const { command, egress } of fake.ran) {
      expect([command, attachesGithubCredential(egress)]).toEqual([
        command,
        / push origin /.test(command),
      ])
    }
  })

  it('pushes to the repository URL with none of the checkout configuration', async () => {
    const { push, ran } = pushing('src/a.ts\n')
    await push()
    const [sent] = ran(/ push origin /)
    expect(sent!.command).toContain('-c remote.origin.url=https://github.com/o/r.git')
    expect(sent!.command).toContain('GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null')
    expect(sent!.command).toContain('-c core.hooksPath=/dev/null')
    expect(sent!.command).not.toContain('-C /work/repo')
  })

  it('takes the credential off between the attempts of a refused push, and after the last', async () => {
    const { push, ran, fake } = pushing('src/a.ts\n', { refused: true })
    await expect(push()).rejects.toThrow(/refused/)
    const attempts = ran(/ push origin /)
    expect(attempts).toHaveLength(6)
    for (const { egress } of attempts) expect(attachesGithubCredential(egress)).toBe(true)
    // The firewall went bare after each attempt, before the next one put the credential back.
    const changes = fake.egressUpdates.map(attachesGithubCredential)
    expect(changes).toEqual(Array.from({ length: 6 }, () => [true, false]).flat())
    expect(attachesGithubCredential(fake.inForce)).toBe(false)
  })

  it('mints a token with workflows for a push whose commits touch .github/workflows, and only for it', async () => {
    const { push, asked, ran, fake } = pushing('src/a.ts\n.github/workflows/ci.yml\n')
    await push()
    expect(asked).toEqual([{ workflows: true }])
    expect(ran(/ push origin /)[0]!.egress[0]).toEqual(githubEgress('with-workflows'))
    expect(attachesGithubCredential(fake.inForce)).toBe(false)
  })

  it("reads every commit since the head GitHub has, renames with both names, and a merge's own resolution", async () => {
    const { push, ran } = pushing('src/a.ts\n', { remoteHead: 'remote1' })
    await push()
    const [log] = ran(/ log --format= /)
    expect(log!.command).toContain('--no-renames')
    expect(log!.command).toContain('--cc')
    expect(log!.command).toContain('remote1..HEAD')
  })

  it('notes on the push the commit it started from and the commit it pushed (#2041)', async () => {
    stages.pushed.length = 0
    await pushing('src/a.ts\n', { remoteHead: 'remote1' }).push()
    // A branch GitHub does not have yet started from the base.
    await pushing('src/a.ts\n').push()
    expect(stages.pushed).toEqual([
      { from: 'remote1', sha: 'abc123' },
      { from: 'base000', sha: 'abc123' },
    ])
  })

  it('reads from the base when the clone does not hold the head GitHub has', async () => {
    const { push, ran } = pushing('src/a.ts\n', { remoteHead: 'gone1', known: false })
    await push()
    expect(ran(/ log --format= /)[0]!.command).toContain('base000..HEAD')
  })

  it('takes the credential off after a push GitHub refused', async () => {
    const made = pushing('', { refused: true })
    await expect(made.push()).rejects.toThrow(/refused/)
    expect(attachesGithubCredential(made.fake.inForce)).toBe(false)
  })
})

describe('the checkout after the checks (#868)', () => {
  let dir: string
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'verify-'))
    git('init', '-q')
    git('config', 'user.email', 't@example.com')
    git('config', 'user.name', 'T')
    writeFileSync(join(dir, 'lock.txt'), 'locked\n')
    writeFileSync(join(dir, '.gitignore'), 'deps/\n')
    git('add', '-A')
    git('commit', '-qm', 'init')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const runOn = (commands: string[]) => {
    const stored: unknown[] = []
    const run = Object.create(Run.prototype) as Record<string, unknown>
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      orderBy: async () => [],
    }
    run.c = {
      deps: {
        db: {
          insert: () => ({ values: async (row: unknown) => void stored.push(row) }),
          select: () => chain,
        },
        sandbox: {},
      },
      taskId: 1,
      row: { repository: 'o/r' },
      repo: { checks: commands.map((command, i) => ({ name: `c${i}`, command })) },
      state: { current: 'build' },
    }
    run.sandbox = { backend: new LocalBackend() }
    run.repoDir = dir
    run.usesChangesets = false
    const verify = (sha: string) =>
      (
        run as unknown as {
          verify: (
            sha: string,
            attempt: number,
            o: { publish: boolean },
          ) => Promise<{ results: { name: string; passed: boolean }[] }>
        }
      ).verify(sha, 1, { publish: false })
    const mergeHead = (head: string) =>
      (
        run as unknown as { mergeHead: (h: string, a: number, d: object) => Promise<unknown> }
      ).mergeHead(head, 1, {})
    return { verify, mergeHead, stored }
  }

  it('puts the checkout back at the verified commit after a check that writes', async () => {
    const sha = git('rev-parse', 'HEAD')
    const { verify } = runOn([
      'echo rewritten > lock.txt && echo new > snapshot.txt && mkdir -p deps && echo d > deps/x',
    ])
    const checked = await verify(sha)
    expect(checked.results.map((r) => r.passed)).toEqual([true])
    expect(git('rev-parse', 'HEAD')).toBe(sha)
    expect(git('status', '--porcelain')).toBe('')
    expect(git('show', `${sha}:lock.txt`)).toBe('locked')
    expect(execFileSync('cat', [join(dir, 'lock.txt')], { encoding: 'utf8' })).toBe('locked\n')
    // What git ignores (the dependencies) stays for the next step.
    expect(execFileSync('cat', [join(dir, 'deps/x')], { encoding: 'utf8' })).toBe('d\n')
  })

  it('puts it back after a failing check too, and keeps the failure', async () => {
    const sha = git('rev-parse', 'HEAD')
    const { verify, stored } = runOn(['echo broken > lock.txt && echo junk > new.txt && exit 1'])
    const checked = await verify(sha)
    expect(checked.results.map((r) => r.passed)).toEqual([false, false])
    expect(stored).toHaveLength(2)
    expect(git('status', '--porcelain')).toBe('')
  })

  it('fails the verification when the checkout cannot be put back', async () => {
    const sha = git('rev-parse', 'HEAD')
    // The check removes the repository, so neither reset nor clean can run.
    const { verify } = runOn([`rm -rf ${dir}/.git`])
    await expect(verify(sha)).rejects.toThrow()
  })

  it('refuses to merge into a checkout with uncommitted changes', async () => {
    const head = git('rev-parse', 'HEAD')
    writeFileSync(join(dir, 'lock.txt'), 'leftover\n')
    const { mergeHead } = runOn([])
    await expect(mergeHead(head)).rejects.toThrow(StageFailure)
    await expect(mergeHead(head)).rejects.toThrow(/uncommitted changes.*lock\.txt/)
  })
})

describe('the hold over a merge the merge agent resolved (#867)', () => {
  const WORK = 'a'.repeat(40)
  const MERGE = 'b'.repeat(40)
  const APPROVED = { verdict: 'approve' as const, summary: 'fine', findings: [] }

  /** A Run at the approval, whose `mergedBeforeIntegration` does what `merge` says. */
  function approving(
    merge: (run: Record<string, unknown>) => string,
    repository = FACTORY_REPOSITORY,
  ) {
    enterMerge.mockClear()
    const run = Object.create(Run.prototype) as Record<string, unknown>
    const fetchIssue = vi.fn(async () => ({ labels: [] as string[] }))
    run.c = {
      deps: { fetchIssue },
      taskId: 1,
      row: { repository, issueNumber: 7 },
      issue: { title: 'T', body: 'B' },
      repo: {},
      branch: 'factory/7',
      state: { current: 'review' },
    }
    run.builder = { name: 'builder' }
    run.reviewer = { name: 'reviewer' }
    run.cost = 0
    run.summary = 'did it'
    run.touched = ['src/server/factory/deliver.ts']
    run.gateScripts = []
    run.resolvedMerge = undefined
    run.resolutionPaths = []
    run.lensNotes = []
    run.secured = async () => undefined
    run.lensed = async () => undefined
    run.reopenedOrEmpty = async () => undefined
    run.checksAt = async () => []
    run.artifactLinksAt = async () => []
    run.mergedBeforeIntegration = async () => merge(run)
    const handed: { sha: string; cause?: string; reason?: string }[] = []
    run.handOver = async (
      sha: string,
      _a: number,
      _h: unknown,
      _o: unknown,
      _c: unknown,
      held?: { cause: string; reason: string },
    ) => {
      handed.push({ sha, cause: held?.cause, reason: held?.reason })
      return { status: 'handoff' }
    }
    const approved = () =>
      (run as unknown as { approved: (...a: unknown[]) => Promise<{ status: string }> }).approved(
        WORK,
        1,
        [],
        APPROVED,
      )
    return { approved, handed, fetchIssue }
  }

  /** What `resolveConflicts` and the review of the resolution leave behind. */
  const resolved =
    (paths: string[], touched = ['src/server/factory/deliver.ts'], gateScripts: unknown[] = []) =>
    (run: Record<string, unknown>) => {
      run.resolvedMerge = MERGE
      run.resolutionPaths = paths
      run.touched = touched
      run.gateScripts = gateScripts
      return MERGE
    }

  it('hands the resolved commit over when the resolution touches a held file', async () => {
    const { approved, handed } = approving(resolved(['src/server/factory/run.ts']))
    expect(await approved()).toEqual({ status: 'handoff' })
    expect(handed).toHaveLength(1)
    expect(handed[0]).toMatchObject({ sha: MERGE, cause: 'agent_configuration' })
    expect(handed[0]!.reason).toContain('src/server/factory/run.ts')
    expect(enterMerge).not.toHaveBeenCalled()
  })

  it('holds a conflicted file the resolution set to the integration branch version, absent from the diff', async () => {
    // The diff from the integration branch no longer lists it; the conflict does.
    const { approved, handed } = approving(
      resolved(['src/server/factory/guards.ts'], ['src/server/factory/deliver.ts']),
    )
    await approved()
    expect(handed[0]).toMatchObject({ sha: MERGE, cause: 'agent_configuration' })
    expect(handed[0]!.reason).toContain('src/server/factory/guards.ts')
  })

  it('holds a protected package script the resolution changed, read by the review of the resolution', async () => {
    const { approved, handed } = approving(
      resolved(
        ['package.json'],
        ['package.json'],
        [{ manifest: 'package.json', scripts: ['test'] }],
      ),
    )
    await approved()
    expect(handed[0]).toMatchObject({ sha: MERGE, cause: 'agent_configuration' })
    expect(handed[0]!.reason).toContain('package.json ("test" scripts)')
  })

  it('holds the checked merge commit when the issue now asks for approval', async () => {
    const { approved, handed, fetchIssue } = approving(() => MERGE)
    fetchIssue.mockResolvedValue({ labels: ['needs-approval'] })
    await approved()
    expect(handed).toMatchObject([{ sha: MERGE, cause: 'owner_approval' }])
    // The inbox shows this reason: it says why the work waits and that approving takes it to the integration branch (#1592).
    expect(handed[0]!.reason).toMatch(/needs-approval label/)
    expect(handed[0]!.reason).toMatch(/takes it to the integration branch/)
    expect(handed[0]!.reason).toMatch(/releases nothing/)
    expect(enterMerge).not.toHaveBeenCalled()
  })

  it.each([{ labels: 'factory' }, { labels: [undefined] }, { labels: [' '] }])(
    'rejects malformed labels from an issue reader: $labels',
    async ({ labels }) => {
      const { approved, fetchIssue } = approving(() => MERGE)
      fetchIssue.mockResolvedValue({ labels: labels as unknown as string[] })
      await expect(approved()).rejects.toThrow(/labels/)
      expect(enterMerge).not.toHaveBeenCalled()
    },
  )

  it('does not queue a merge when the current labels cannot be read', async () => {
    const { approved, fetchIssue } = approving(() => MERGE)
    fetchIssue.mockRejectedValue(new Error('issue unavailable'))
    await expect(approved()).rejects.toThrow('issue unavailable')
    expect(enterMerge).not.toHaveBeenCalled()
  })

  it('goes on to merge when the resolution touches no held file', async () => {
    const { approved, handed } = approving(resolved(['src/server/factory/deliver.ts']))
    expect(await approved()).toMatchObject({ status: 'merging', sha: MERGE })
    expect(handed).toEqual([])
    expect(enterMerge).toHaveBeenCalledTimes(1)
  })

  it('does not hold a clean merge for the files it brought in from the base', async () => {
    const { approved, handed } = approving(() => MERGE)
    expect(await approved()).toMatchObject({ status: 'merging', sha: MERGE })
    expect(handed).toEqual([])
  })

  it('holds nothing of the same paths in another repository', async () => {
    const { approved, handed } = approving(resolved(['src/server/factory/run.ts']), 'o/r')
    expect(await approved()).toMatchObject({ status: 'merging' })
    expect(handed).toEqual([])
  })

  it('reads as resolved the conflicted files and every file the merge leaves unlike both parents', async () => {
    const backend = new FakeBackend((command) =>
      command.includes('diff-tree')
        ? { stdout: 'src/server/factory/run.ts\nREADME.md\n' }
        : undefined,
    )
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.sandbox = { backend }
    run.repoDir = '/work/repo'
    const paths = await (
      run as unknown as { resolvedPaths: (f: string[]) => Promise<string[]> }
    ).resolvedPaths(['README.md', 'src/server/factory/guards.ts'])
    expect(paths).toEqual([
      'README.md',
      'src/server/factory/guards.ts',
      'src/server/factory/run.ts',
    ])
    expect(backend.commands).toHaveLength(1)
    expect(backend.commands[0]).toMatch(
      /-C \/work\/repo diff-tree -r -c --no-commit-id --name-only HEAD$/,
    )
  })
})

describe('approved work with nothing beyond the integration branch (#1230)', () => {
  const WORK = 'a'.repeat(40)
  const HEAD = 'c'.repeat(40)
  const APPROVED = { verdict: 'approve' as const, summary: 'fine', findings: [] }

  /**
   * A Run at the approval of #1219: the integration head was fetched and merged, and `git merge-base --is-ancestor`
   * answers `exitCode` for the work against that head.
   */
  function approving(exitCode: number, diffExit = 1) {
    enterMerge.mockClear()
    stages.entered = []
    const comments: string[] = []
    const backend = new FakeBackend((command) => {
      if (command.includes('merge-base --is-ancestor'))
        return { exitCode, stderr: exitCode > 1 ? 'fatal: Not a valid commit name' : '' }
      // `git diff --quiet` answers 0 for the same tree, 1 for a net change (#1572).
      if (command.includes('diff --quiet'))
        return { exitCode: diffExit, stderr: diffExit > 1 ? 'fatal: bad object' : '' }
      return undefined
    })
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      deps: { fetchIssue: async () => ({ labels: [] }) },
      taskId: 1,
      row: { repository: 'o/r', issueNumber: 1219 },
      issue: { title: 'T', body: 'B' },
      repo: {},
      branch: 'factory/1219',
      state: { current: 'review' },
      token: 't',
      api: {
        commentOnIssue: async (_r: string, _t: string, _n: number, body: string) =>
          void comments.push(body),
      },
    }
    run.sandbox = { backend }
    run.repoDir = '/work/repo'
    run.builder = { name: 'builder' }
    run.reviewer = { name: 'reviewer' }
    run.cost = 0
    run.summary = 'I made no code change: this is how the staging host is configured.'
    run.touched = []
    run.gateScripts = []
    run.resolutionPaths = []
    run.lensNotes = []
    run.secured = async () => undefined
    run.lensed = async () => undefined
    run.reopenedOrEmpty = async () => undefined
    run.checksAt = async () => []
    run.artifactLinksAt = async () => []
    run.mergedBeforeIntegration = async () => {
      run.integrationHead = HEAD
      return WORK
    }
    const approved = () =>
      (run as unknown as { approved: (...a: unknown[]) => Promise<unknown> }).approved(
        WORK,
        1,
        [],
        APPROVED,
      )
    return { approved, comments, backend }
  }

  it('hands over with the answer on the issue, and opens no pull request', async () => {
    const { approved, comments, backend } = approving(0)
    expect(await approved()).toMatchObject({ status: 'handoff', sha: WORK, pullRequestUrl: null })
    expect(backend.commands.at(-1)).toContain(`merge-base --is-ancestor ${WORK} ${HEAD}`)
    expect(enterMerge).not.toHaveBeenCalled()
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain('how the staging host is configured')
    expect(stages.entered).toEqual([
      expect.objectContaining({
        stage: 'handoff',
        detail: expect.objectContaining({ cause: 'approved_no_change', sha: WORK }),
      }),
    ])
  })

  it('goes on to merge work that has commits beyond the integration head', async () => {
    const { approved, comments } = approving(1)
    expect(await approved()).toMatchObject({ status: 'merging', sha: WORK })
    expect(enterMerge).toHaveBeenCalledTimes(1)
    expect(comments).toEqual([])
  })

  it('fails rather than call work empty when git cannot compare', async () => {
    const { approved, comments } = approving(128)
    await expect(approved()).rejects.toThrow(StageFailure)
    expect(enterMerge).not.toHaveBeenCalled()
    expect(comments).toEqual([])
    expect(stages.entered).toEqual([])
  })

  it('ends as no change, opening no pull request, for commits that cancel each other (#1572)', async () => {
    const { approved, comments, backend } = approving(1, 0)
    const failure = await approved().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(StageFailure)
    const message = (failure as Error).message
    expect(message.startsWith(NO_CHANGE)).toBe(true)
    expect(message).toContain('no net change')
    expect(message).toContain('how the staging host is configured')
    expect(backend.commands).toContainEqual(expect.stringContaining(`diff --quiet ${HEAD} ${WORK}`))
    expect(enterMerge).not.toHaveBeenCalled()
    expect(comments).toEqual([])
    expect(stages.entered).toEqual([])
  })

  it('fails rather than call work empty when git cannot diff against the integration head (#1572)', async () => {
    const { approved, comments } = approving(1, 128)
    const failure = await approved().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(StageFailure)
    expect((failure as Error).message.startsWith(NO_CHANGE)).toBe(false)
    expect((failure as Error).message).toContain('git exited 128')
    expect(enterMerge).not.toHaveBeenCalled()
    expect(comments).toEqual([])
    expect(stages.entered).toEqual([])
  })
})

describe('an unchanged send-back of finished pull request work (#1627)', () => {
  const X = 'f'.repeat(40)
  const PR = 'https://github.com/o/r/pull/941'
  const FINISHED = { branch: 'factory/853', sha: X, pullRequestUrl: PR, delivery: 'pull_request' }

  /** A Run sent back with a request on the head X of an open pull request, whose agent changed nothing. */
  function sentBack(lastDone: unknown) {
    stages.entered = []
    const comments: string[] = []
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      deps: {},
      taskId: 3102,
      row: {
        repository: 'o/r',
        issueNumber: 853,
        pullRequestUrl: PR,
        headSha: X,
        mergedSha: null,
        resolvedSha: null,
        awaitingCiSha: null,
      },
      branch: 'factory/853',
      token: 't',
      continuation: { feedback: 'Address the review comment.' },
      api: {
        commentOnIssue: async (_r: string, _t: string, _n: number, body: string) =>
          void comments.push(body),
      },
    }
    run.cost = 0
    run.hasNothingToCommit = async () => true
    run.lastDone = async () => lastDone
    run.previousHandoff = async () => ({})
    // The draft and the auto-merge hold of a handoff (#1073) are this call.
    let held = 0
    run.holdForPerson = async () => void held++
    const answer = () =>
      (
        run as unknown as { answeredWithNoChange: (f: unknown) => Promise<unknown> }
      ).answeredWithNoChange({ ok: true, summary: 'The change is already on the branch.' })
    return { answer, comments, held: () => held }
  }

  it('returns to done waiting on X, with its delivery, when the head is the commit it last finished on', async () => {
    const { answer, comments, held } = sentBack({ ...FINISHED, change: { files: 2 } })
    expect(await answer()).toMatchObject({ status: 'done', sha: X, pullRequestUrl: PR })
    expect(held()).toBe(0)
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain('The change is already on the branch.')
    expect(stages.entered).toEqual([
      {
        stage: 'done',
        detail: expect.objectContaining({
          sha: X,
          pullRequestUrl: PR,
          delivery: 'pull_request',
          change: { files: 2 },
          unchanged: true,
        }),
        patch: { awaitingCiSha: X },
      },
    ])
  })

  it.each([
    ['no done event', undefined],
    ['a done event on another commit', { ...FINISHED, sha: 'e'.repeat(40) }],
  ])('keeps the handoff and the draft when the head was never finished (%s)', async (_, done) => {
    const { answer, comments, held } = sentBack(done)
    expect(await answer()).toMatchObject({ status: 'handoff', sha: X, pullRequestUrl: PR })
    expect(held()).toBe(1)
    expect(comments).toHaveLength(1)
    expect(stages.entered).toEqual([
      {
        stage: 'handoff',
        detail: expect.objectContaining({
          unchanged: true,
          reason: expect.stringMatching(/rework changed nothing/),
        }),
      },
    ])
  })

  it('gives back only a pull request delivery that finished the head and waited', () => {
    expect(finishedDelivery(FINISHED, X)).toEqual({ delivery: 'pull_request' })
    expect(finishedDelivery({ ...FINISHED, risk: { level: 'low' } }, X)).toEqual({
      delivery: 'pull_request',
      risk: { level: 'low' },
    })
    expect(finishedDelivery(FINISHED, 'e'.repeat(40))).toBeUndefined()
    expect(finishedDelivery({ ...FINISHED, delivery: 'integrate' }, X)).toBeUndefined()
    expect(finishedDelivery({ sha: X, awaitingChecks: ['CI'] }, X)).toBeUndefined()
    expect(finishedDelivery({ ...FINISHED, integrationError: 'another base' }, X)).toBeUndefined()
    expect(finishedDelivery(null, X)).toBeUndefined()
    expect(finishedDelivery(undefined, X)).toBeUndefined()
  })
})

describe('a conflict whose merge agent starts in a renewed session (#1213)', () => {
  const WORK = 'a'.repeat(40)
  const HEAD = 'c'.repeat(40)
  /** What e2b's `SandboxNotRunningError` says of a sandbox its proxy no longer knows. */
  const GONE =
    "[unavailable] The sandbox was not found: The sandbox was killed or reached its timeout. You can modify the sandbox timeout by passing 'timeoutMs' when starting the sandbox or calling '.setTimeout' on the sandbox with the desired timeout."
  const MINUTE = 60_000

  /**
   * A Run at a conflict, 40 minutes into a one-hour session: the merge agent's pass needs a new session, which
   * `renewSession` makes. The sandbox before it answers like E2B once its snapshot stopped it.
   */
  function conflicted(restoredGone = false) {
    let stopped = false
    const old = new FakeBackend((command) => {
      if (stopped) throw new Error(GONE)
      if (command.includes('rev-parse HEAD')) return { stdout: `${WORK}\n` }
      if (command.includes('merge --no-edit')) return { exitCode: 1, stderr: 'CONFLICT (content)' }
      return undefined
    })
    const renewed = new FakeBackend((command) => {
      if (restoredGone) throw new Error(GONE)
      if (command.includes('rev-list --parents')) return { stdout: `m ${WORK} ${HEAD}\n` }
      return undefined
    })
    const given: unknown[] = []
    const merger = {
      name: 'fake-merger',
      run: async (backend: FakeBackend) => {
        given.push(backend)
        await backend.execute('claude --print')
        return { ok: true, summary: 'resolved' }
      },
    }
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      deps: {
        db: {},
        sandbox: {
          name: 'e2b',
          maxSessionMs: 60 * MINUTE,
          create: vi.fn(),
          restore: async () => ({
            backend: renewed,
            stop: async () => {},
            updateEgress: async () => {},
          }),
          deleteSnapshot: async () => {},
        },
        timeouts: { sandboxMs: 360 * MINUTE, agentMs: 60 * MINUTE },
        github: { installationToken: async () => ({ token: 't2' }) },
        author: { name: 'bot', email: 'bot@example.com' },
      },
      taskId: 1,
      row: { repository: 'o/r', issueNumber: 7 },
      issue: { title: 'T', body: 'B' },
      repo: {},
      branch: 'factory/7',
      state: { current: 'push' },
      token: 't',
      knowledge: false,
    }
    run.spec = { timeoutMs: 60 * MINUTE, cacheKey: 'o/r', egress: [{ domain: 'github.com' }] }
    run.startedAt = Date.now() - 40 * MINUTE
    run.sessionStartedAt = Date.now() - 40 * MINUTE
    run.sandbox = {
      backend: old,
      stop: async () => {},
      snapshot: async () => {
        stopped = true
        return 'snap-1'
      },
    }
    run.repoDir = '/work/repo'
    run.merger = merger
    run.settle = (
      _who: unknown,
      _role: string,
      _attempt: number,
      call: (...a: unknown[]) => unknown,
    ) => call(() => {}, undefined)
    run.commitAndPush = async () => 'm'
    const resolve = () =>
      (
        run as unknown as {
          resolveConflicts: (
            h: string,
            f: string[],
            m: string,
            a: number,
            d: object,
          ) => Promise<string>
        }
      ).resolveConflicts(HEAD, ['a.ts'], 'Merge', 1, {})
    return { resolve, old, renewed, given, run }
  }

  it('gives the merge agent and the checks of its resolution the restored sandbox', async () => {
    stages.entered = []
    const { resolve, old, renewed, given } = conflicted()
    expect(await resolve()).toBe('m')
    expect(stages.entered.map((e) => e.stage)).toEqual(['sandbox', 'build'])
    expect(given).toEqual([renewed])
    // Nothing went to the sandbox the snapshot stopped once it was stopped.
    expect(old.commands.some((c) => c.includes('claude'))).toBe(false)
    expect(renewed.commands.some((c) => c.includes('rev-list --parents'))).toBe(true)
  })

  // How the run records it, and that it retries, is in run-task.integration.test.ts, through `fail`.
  it("passes the provider's words on when the restored sandbox is gone at its first command", async () => {
    const { resolve, given, renewed } = conflicted(true)
    await expect(resolve()).rejects.toThrow(GONE)
    expect(given).toEqual([renewed])
    expect(renewed.commands).toEqual(['claude --print'])
  })
})

describe('the approval kept for a clean merge (#870)', () => {
  const APPROVAL = {
    id: 1,
    round: 2,
    reviewer: 'fake-reviewer',
    verdict: 'approve',
    summary: 'Looks right.',
    findings: [{ severity: 'minor', file: 'a.ts', issue: 'naming' }],
  }
  const LENS = {
    id: 2,
    round: 2,
    reviewer: 'lens:docs (fake-reviewer)',
    verdict: 'changes',
    summary: 'AGENTS.md is stale.',
    findings: [{ severity: 'major', file: 'AGENTS.md', issue: 'stale table' }],
  }

  it('copies the last review a lens did not write, rendered from the query itself', async () => {
    const inserted: Record<string, unknown>[] = []
    const dialect = new PgDialect()
    const query = {
      from: () => query,
      where: (cond: SQL) => {
        const { sql } = dialect.sqlToQuery(cond)
        // The rows the condition keeps, newest first, as Postgres would read them.
        const kept = [LENS, APPROVAL].filter(
          (r) => !sql.includes('not like') || !r.reviewer.startsWith('lens:'),
        )
        return { orderBy: () => ({ limit: async () => kept.slice(0, 1) }) }
      },
    }
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      taskId: 7,
      repo: { baseBranch: 'workspace' },
      deps: {
        db: {
          select: () => query,
          insert: () => ({
            values: async (row: Record<string, unknown>) => void inserted.push(row),
          }),
        },
      },
    }

    await (
      run as unknown as { keepApprovalForMerge: (a: string, m: string, h: string) => Promise<void> }
    ).keepApprovalForMerge('a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40))

    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({
      taskId: 7,
      round: 2,
      sha: 'b'.repeat(40),
      reviewer: 'fake-reviewer',
      verdict: 'approve',
      findings: APPROVAL.findings,
    })
    expect(inserted[0].summary).toContain('Looks right.')
    expect(inserted[0].summary).not.toContain('AGENTS.md is stale.')
  })
})

describe('a conflict send-back whose GitHub token is renewed (#869)', () => {
  afterEach(() => vi.useRealTimers())

  it('calls the GitHub API with the renewed token and keeps the files in conflict in its feedback', async () => {
    vi.useFakeTimers()
    const backend = new FakeBackend((command) =>
      command.includes('merge-tree')
        ? { exitCode: 1, stdout: 'tree\0src/a.ts\0docs/b.md\0' }
        : undefined,
    )
    const tokens: string[] = []
    const c = {
      deps: { github: { installationToken: async () => ({ token: 'github-2' }) } },
      row: { repository: 'o/r' },
      repo: {},
      branch: 'factory/7',
      taskId: 1,
      token: 'github-1',
      continuation: { feedback: `${CONFLICT_NOTE_OPENING}workspace.` },
      api: {
        branchAhead: async (_repo: string, token: string) => {
          tokens.push(token)
          return { aheadBy: 1 }
        },
        reopenPullRequest: async (_repo: string, token: string) => void tokens.push(token),
      },
    }
    const statics = Run as unknown as {
      withCredentials: (c: unknown, s: unknown, e: EgressRule[]) => unknown
      withConflictFiles: (
        c: unknown,
        b: unknown,
        dir: string,
        sha: string,
      ) => Promise<{ continuation: { feedback: string } }>
    }
    // The renewal starts on the context before the conflict files are read, as `prepare` does.
    statics.withCredentials(c, { backend, stop: async () => {}, updateEgress: async () => {} }, [
      githubEgress('github-1'),
    ])
    const told = await statics.withConflictFiles(c, backend, '/work/repo', 'b'.repeat(40))
    expect(told.continuation.feedback).toContain('src/a.ts')
    expect(told.continuation.feedback).toContain('docs/b.md')

    await vi.advanceTimersByTimeAsync(CREDENTIAL_RENEWAL_MS)

    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = told
    run.recordedPullRequest = async () => ({ state: 'closed', merged: false, number: 3, url: 'u' })
    await (
      run as unknown as { reopenedOrEmpty: (sha: string) => Promise<unknown> }
    ).reopenedOrEmpty('a'.repeat(40))
    expect(tokens).toEqual(['github-2', 'github-2'])
  })
})

describe('the rework budgets of a run resumed after a question (#874)', () => {
  const FAILING = [{ name: 'test', command: 'pnpm test', passed: false, output: 'red' }]

  /**
   * A Run whose checks always fail and whose rework is scripted; `ask`, `firstPass` and `loop` are the real
   * ones. The waiting events the run records are what the database gives back to the resumed run.
   */
  function failingRun(opts: { resuming?: object; askOnRework?: number } = {}) {
    const reworks: number[] = []
    const waiting = () =>
      stages.entered
        .filter((e) => e.stage === 'waiting')
        .map((e, i) => ({ id: i + 1, stage: 'waiting', detail: e.detail }))
        .reverse()
    const chain = {
      values: () => Object.assign(Promise.resolve(), { returning: async () => [{ id: 1 }] }),
    }
    const db = {
      transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
      insert: () => chain,
      update: () => ({ set: () => ({ where: async () => {} }) }),
      select: () => ({ from: () => ({ where: () => ({ orderBy: async () => waiting() }) }) }),
    }
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      taskId: 1,
      deps: { db, sandbox: { name: 'fake', restore: async () => {} } },
      row: { repository: 'o/r', issueNumber: 7 },
      api: { commentOnIssue: async () => 'comment-2' },
      token: 't',
      state: { current: 'start' },
      resuming: opts.resuming,
    }
    run.restored = opts.resuming !== undefined
    run.securitySeen = new Set<string>()
    run.securityReworks = 0
    run.lensReworks = 0
    run.checkReworks = 0
    run.builder = { name: 'fake-builder', resume: async () => ({ ok: true, summary: '' }) }
    run.sandbox = { snapshot: async () => 'snap-1' }
    run.sessionId = 's1'
    run.repoDir = '/work/repo'
    run.baseSha = 'a'.repeat(40)
    run.cost = 0
    run.priorCounts = async () => []
    run.agentTimeout = async () => 60_000
    run.settle = async () => ({ ok: true, summary: 'done', sessionId: 's1' })
    run.applyFixes = async (sha: string) => ({ sha })
    run.verify = async () => ({
      verdict: { open: false, reasons: ['test failed'] },
      results: FAILING,
    })
    run.refuseRedBase = async () => {}
    run.rework = async function (
      this: { ask: (t: string, a: number) => Promise<never> },
      attempt: number,
    ) {
      reworks.push(attempt)
      if (reworks.length === opts.askOnRework) await this.ask('which fixture?', attempt)
      return `sha-${attempt}`
    }
    const api = run as unknown as {
      loop: (sha: string) => Promise<unknown>
      firstPass: () => Promise<unknown>
      securitySeen: Set<string>
      securityReworks: number
      lensReworks: number
      checkReworks: number
    }
    return { api, reworks }
  }

  beforeEach(() => {
    stages.entered.length = 0
  })

  it('gives no further check rework to a run resumed from a question asked on the last one', async () => {
    const first = failingRun({ askOnRework: MAX_CHECK_REWORKS })
    await expect(first.api.loop('sha-0')).rejects.toMatchObject({ result: { status: 'waiting' } })
    expect(first.reworks).toHaveLength(MAX_CHECK_REWORKS)
    const parked = stages.entered.find((e) => e.stage === 'waiting')!.detail
    expect(parked).toMatchObject({
      commentId: 'comment-2',
      budgets: { checkReworks: MAX_CHECK_REWORKS },
    })

    const resuming = {
      commentId: 'comment-2',
      sessionId: 's1',
      attempt: MAX_CHECK_REWORKS + 1,
      body: 'q',
      answer: 'a',
    }
    const resumed = failingRun({ resuming })
    await resumed.api.firstPass()
    await expect(resumed.api.loop('sha-r')).rejects.toBeInstanceOf(StageFailure)
    expect(resumed.reworks).toEqual([])
  })

  it('keeps the security and lens budgets, and the findings already seen, across two questions', async () => {
    const first = failingRun({ askOnRework: 1 })
    first.api.securitySeen.add('a.ts:sql')
    first.api.securityReworks = 1
    first.api.lensReworks = 1
    await expect(first.api.loop('sha-0')).rejects.toMatchObject({ result: { status: 'waiting' } })

    // The resumed builder asks again before any rework: the second question keeps what the first one kept.
    const resuming = { commentId: 'comment-2', sessionId: 's1', attempt: 2, body: 'q', answer: 'a' }
    const second = failingRun({ resuming, askOnRework: 1 })
    await second.api.firstPass()
    expect(second.api.securitySeen).toEqual(new Set(['a.ts:sql']))
    expect([second.api.securityReworks, second.api.lensReworks, second.api.checkReworks]).toEqual([
      1, 1, 1,
    ])
    await expect(second.api.loop('sha-1')).rejects.toMatchObject({ result: { status: 'waiting' } })
    expect(stages.entered.filter((e) => e.stage === 'waiting').at(-1)!.detail).toMatchObject({
      budgets: { checkReworks: 2, securityReworks: 1, securitySeen: ['a.ts:sql'], lensReworks: 1 },
    })
  })

  it('takes nothing from the waiting event of another question', async () => {
    const first = failingRun({ askOnRework: 1 })
    await expect(first.api.loop('sha-0')).rejects.toMatchObject({ result: { status: 'waiting' } })
    const resuming = { commentId: 'comment-1', sessionId: 's1', attempt: 2, body: 'q', answer: 'a' }
    const other = failingRun({ resuming })
    await other.api.firstPass()
    expect(other.api.checkReworks).toBe(0)
  })

  it('starts a fresh run with every budget unspent', async () => {
    const fresh = failingRun()
    await expect(fresh.api.loop('sha-0')).rejects.toBeInstanceOf(StageFailure)
    expect(fresh.reworks).toHaveLength(MAX_CHECK_REWORKS)
  })

  it('reads a waiting event that kept no budgets, or kept nonsense, as none spent', () => {
    const none = { checkReworks: 0, securityReworks: 0, securitySeen: [], lensReworks: 0 }
    expect(budgetsOf(undefined)).toEqual(none)
    expect(budgetsOf(null)).toEqual(none)
    expect(budgetsOf({ question: 'q' })).toEqual(none)
    expect(
      budgetsOf({
        budgets: { checkReworks: -1, securityReworks: 1.5, securitySeen: 'x', lensReworks: '2' },
      }),
    ).toEqual(none)
    expect(
      budgetsOf({
        budgets: { checkReworks: 2, securityReworks: 1, securitySeen: ['k', 3], lensReworks: 1 },
      }),
    ).toEqual({ checkReworks: 2, securityReworks: 1, securitySeen: ['k'], lensReworks: 1 })
  })
})

describe('the private Go modules of a checkout (#1605)', () => {
  const BASE = 'module x\nrequire github.com/o/contracts v1.0.0\n'

  /** `Run.checkout` on a sandbox whose firewall goes through a real gate; `branch` is the go.mod on disk. */
  async function checkout(branch: string, continuation?: object) {
    const egress: EgressRule[] = [githubEgress('github-1'), { domain: 'proxy.golang.org' }]
    const updates: EgressRule[][] = []
    const gate = githubGate(egress, async (rules) => void updates.push(rules()))
    const ran: { command: string; firewall?: EgressRule[] }[] = []
    const backend = new FakeBackend((command) => {
      ran.push({ command, firewall: updates.at(-1) })
      if (command.includes('--show-toplevel')) return { stdout: '/work/work\n' }
      if (/rev-parse HEAD$/.test(command)) return { stdout: 'b'.repeat(40) + '\n' }
      if (command.includes(` show '${'b'.repeat(40)}:go.mod'`)) return { stdout: BASE }
      if (/^cat '[^']*\/go\.mod'/.test(command)) return { stdout: branch }
      return undefined
    })
    const asked: unknown[] = []
    const c = {
      deps: {
        github: {
          installationToken: async (_repo: string, options?: unknown) => {
            asked.push(options)
            return { token: 'read-token' }
          },
        },
      },
      row: { repository: 'o/r' },
      repo: {},
      branch: 'factory/7',
      continuation,
    }
    const statics = Run as unknown as {
      checkout: (
        c: unknown,
        b: unknown,
        online: unknown,
        withToken: unknown,
        restored: boolean,
      ) => Promise<unknown>
    }
    const done = statics
      .checkout(
        c,
        backend,
        <T>(step: () => Promise<T>) => gate.during(step),
        <T>(step: () => Promise<T>, token: string) => gate.during(step, token),
        false,
      )
      .catch((error: unknown) => error)
    return { done: await done, ran, updates, gate, asked }
  }

  it('downloads private Go modules during the clone, with the credential off before the agent', async () => {
    const { done, ran, updates, gate, asked } = await checkout(BASE)

    expect(done).not.toBeInstanceOf(Error)
    expect(asked).toEqual([{ read: ['contracts'] }])
    const clone = ran.find((r) => / clone /.test(r.command))
    const download = ran.find((r) => r.command.includes('go mod download'))
    expect(clone?.firewall?.[0]).toEqual(githubEgress('github-1'))
    expect(download?.firewall?.[0]).toEqual(githubEgress('read-token'))
    expect(ran.indexOf(download!)).toBeGreaterThan(ran.indexOf(clone!))
    // Nothing of GitHub's is left on the firewall when the checkout hands the sandbox to the agents.
    expect(attachesGithubCredential(updates.at(-1)!)).toBe(false)
    expect(gate.inForce()).toEqual([{ domain: 'github.com' }, { domain: 'proxy.golang.org' }])
  })

  it('reads no repository a continued branch added to go.mod, and fails before any agent naming it', async () => {
    const { done, ran, asked } = await checkout(`${BASE}require github.com/o/secrets v0.1.0\n`, {
      feedback: 'fix it',
    })

    expect(done).toBeInstanceOf(Error)
    expect((done as Error).message).toContain(
      'the private Go module github.com/o/secrets is not required on the integration branch',
    )
    expect(asked).toEqual([])
    expect(ran.some((r) => r.command.includes('go mod download'))).toBe(false)
  })
})

describe('a push to an open pull request of a repository that keeps its merge', () => {
  /** A Run on task work whose pull request is open, in a repository of the given delivery. */
  function pushing(delivery: 'pull_request' | 'integrate', pullRequestUrl: string | null) {
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = { repo: { delivery }, row: { pullRequestUrl } }
    let held = 0
    run.holdForPerson = async () => void held++
    const draft = () =>
      (run as unknown as { draftBeforePush: () => Promise<void> }).draftBeforePush()
    return { draft, held: () => held }
  }

  it('makes the pull request a draft before the first push of the run, and only once', async () => {
    // The repository's CI runs once, on the head the factory marks ready at the end (Paulo, 2026-12-27).
    const { draft, held } = pushing('pull_request', 'https://github.com/o/r/pull/1771')
    await draft()
    await draft()
    expect(held()).toBe(1)
  })

  it.each([
    ['a repository the factory integrates', 'integrate', 'https://github.com/o/r/pull/9'],
    ['work with no pull request yet', 'pull_request', null],
  ] as const)('leaves %s alone', async (_, delivery, url) => {
    const { draft, held } = pushing(delivery, url)
    await draft()
    expect(held()).toBe(0)
  })
})

/** A Run with only what `settle` touches, and an agent whose pass ends with `result`. */
function guardedRun(result: HarnessResult, toolGuarded = true) {
  const chain: Record<string, unknown> = {
    values: () => Object.assign(Promise.resolve(), { returning: async () => [{ id: 1 }] }),
    set: () => chain,
    where: async () => undefined,
  }
  const run = runWithBuiltinSkills()
  run.c = {
    deps: {
      db: {
        insert: () => chain,
        update: () => chain,
        select: () => ({ from: () => ({ where: async () => [] }) }),
      },
    },
    row: { repository: 'o/r' },
    taskId: 1,
    state: { current: 'build' },
    token: 'github-1',
  }
  run.cost = 0
  const events: AgentEvent[] = []
  run.transcript = {
    sink: () => (event: AgentEvent) => void events.push(event),
    drain: async () => {},
    flush: async () => {},
    last: 0,
  }
  const agent = {
    name: 'claude-code',
    toolGuarded,
    egress: async () => [],
    run: async () => result,
  } as unknown as CodingHarness
  const settle = () =>
    (
      run as unknown as {
        settle: (
          who: CodingHarness,
          role: 'builder',
          attempt: number,
          call: PassCall,
        ) => Promise<HarnessResult>
      }
    ).settle(agent, 'builder', 1, () => agent.run(new FakeBackend(() => undefined), {} as never))
  return { settle, events }
}

describe('the trust layer guard on a pass (#1957)', () => {
  beforeEach(() => {
    stages.guarded.length = 0
  })

  it('records each block as an enforcement event and the counts on the stage', async () => {
    const { settle, events } = guardedRun({
      ok: true,
      summary: 'done',
      toolGuard: {
        blocked: 1,
        modified: 2,
        unreachable: 0,
        blocks: [
          { tool: 'Bash', reason: 'Blocked by the trust layer: a destructive shell command' },
        ],
      },
    })
    expect(await settle()).toMatchObject({ ok: true })
    expect(events).toEqual([
      {
        kind: 'enforcement',
        tool: 'Bash',
        content: 'Blocked by the trust layer: a destructive shell command',
      },
    ])
    expect(stages.guarded).toEqual([{ role: 'builder', counts: { blocked: 1, modified: 2 } }])
  })

  it('fails the run naming the trust layer when the guard was down', async () => {
    const reason =
      'The trust layer could not be reached, so this tool call is refused: it answered 503.'
    const { settle, events } = guardedRun({
      ok: true,
      summary: 'done',
      toolGuard: {
        blocked: 0,
        modified: 0,
        unreachable: 2,
        blocks: [
          { tool: 'Bash', reason },
          { tool: 'Read', reason },
        ],
      },
    })
    const failure = await settle().catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(TrustGuardUnreached)
    expect(String(failure)).toMatch(
      /trust layer's guard could not be reached, so 2 tool calls of the builder were refused/,
    )
    expect(events.map((e) => e.kind)).toEqual(['enforcement', 'enforcement'])
  })

  it('records nothing for an unguarded pass with the trust layer off, and marks one with it on', async () => {
    expect(await guardedRun({ ok: true, summary: 'done' }, false).settle()).toMatchObject({
      ok: true,
    })
    expect(stages.guarded).toEqual([])
    vi.stubEnv('FACTORY_TRUST_BASE_URL', 'https://app.getloopscale.com/v1/trust')
    vi.stubEnv('FACTORY_TRUST_TOKEN', 'loopscale_live_abc123')
    try {
      await guardedRun({ ok: true, summary: 'done' }, false).settle()
    } finally {
      vi.unstubAllEnvs()
    }
    expect(stages.guarded).toEqual([
      { role: 'builder', counts: { blocked: 0, modified: 0, unguarded: true } },
    ])
  })
})

describe('which pushes are a builder pass its own (#2041)', () => {
  /** A run whose every step is stubbed, recording the detail of each push it asks for. */
  function stubbed(over: Record<string, unknown> = {}) {
    const pushes: Record<string, unknown>[] = []
    const run = Object.create(Run.prototype) as Record<string, unknown>
    const chain = { set: () => ({ where: async () => {} }) }
    Object.assign(run, {
      c: {
        taskId: 1,
        deps: { db: { update: () => chain } },
        row: { repository: 'o/r', issueNumber: 7 },
        issue: { title: 'T', body: '' },
        branch: 'factory/7',
        state: { current: 'build' },
      },
      builder: { name: 'fake-builder', resume: async () => ({}) },
      commitAndPush: async (_message: string, detail: Record<string, unknown>) => {
        pushes.push(detail)
        return 'pushed1'
      },
      mergeWithoutAgent: async () => undefined,
      installProject: async () => {},
      planChange: async () => {},
      firstPass: async () => ({ ok: true, summary: 'done', costUsd: 1 }),
      settle: async () => ({ ok: true, summary: 'done', costUsd: 1 }),
      agentTimeout: async () => 1000,
      keepLearned: async () => {},
      keepGaps: async () => {},
      askIfAsked: async () => {},
      unreviewedHeadLeftAsItIs: async () => false,
      closedPullRequestContinued: async () => undefined,
      answeredWithNoChange: async () => undefined,
      resolvedAlready: async () => undefined,
      startedFromBranch: async () => false,
      hasNothingToCommit: async () => false,
      firstMessage: () => 'T',
      ...over,
    })
    return { run: run as Record<string, (...args: unknown[]) => Promise<unknown>>, pushes }
  }

  it('marks the push of a first build', async () => {
    const { run, pushes } = stubbed()
    expect(await run.start!()).toEqual({ sha: 'pushed1' })
    expect(pushes).toEqual([expect.objectContaining({ builder: true })])
  })

  it('marks the push of a rework', async () => {
    const { run, pushes } = stubbed()
    expect(await run.rework!(2, [], [])).toBe('pushed1')
    expect(pushes).toEqual([expect.objectContaining({ builder: true, rework: true, attempt: 2 })])
  })

  it('marks the push that keeps the work of a builder cut at its time limit', async () => {
    const { run, pushes } = stubbed()
    await expect(
      run.failUnfinished!(
        { ok: false, timedOut: true, summary: 'cut' },
        'the agent did not finish',
      ),
    ).rejects.toThrow(/kept in commit pushed1/)
    expect(pushes).toEqual([{ timedOut: true, builder: true }])
  })

  it('never marks the push of the automatic fixes, though they follow a builder pass', async () => {
    const backend = new FakeBackend((command) =>
      command.includes('write-tree')
        ? { stdout: 'tree1\n' }
        : command.includes('status --porcelain')
          ? { stdout: ' M src/a.ts\n' }
          : {},
    )
    const { run, pushes } = stubbed({
      c: {
        taskId: 1,
        deps: { db: {}, sandbox: {} },
        row: { repository: 'o/r', issueNumber: 7 },
        issue: { title: 'T', body: '' },
        repo: { fixes: ['pnpm format'] },
        branch: 'factory/7',
        state: { current: 'build' },
      },
      sandbox: { backend },
      repoDir: '/work/repo',
    })
    expect(await run.applyFixes!('built1', { attempt: 1 })).toMatchObject({
      sha: 'pushed1',
      fixedFrom: 'built1',
    })
    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toMatchObject({ attempt: 1, fixes: expect.any(Array) })
    expect(pushes[0]).not.toHaveProperty('builder')
  })

  it('never marks the push of the factory merging the base, which no builder made', async () => {
    const { run, pushes } = stubbed({
      c: {
        taskId: 1,
        deps: { db: {} },
        row: { repository: 'o/r', issueNumber: 7 },
        issue: { title: 'T', body: '' },
        repo: {},
        branch: 'factory/7',
        state: { current: 'build' },
      },
      baseSha: 'base000',
      integrateHead: async (_head: string, _attempt: number, detail: Record<string, unknown>) => ({
        sha: await (run.commitAndPush as (m: string, d: object) => Promise<string>)(
          'Merge',
          detail,
        ),
        resolved: false,
      }),
    })
    expect(await run.mergeBase!()).toBe('pushed1')
    expect(pushes).toEqual([{ mergeBase: 'base000' }])
    expect(pushes[0]).not.toHaveProperty('builder')
  })
})
