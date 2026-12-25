import { changeOverlay, overlayAction, overlayView } from './overlay'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { ChecksProof, StoredProof } from '../../shared/panel'
import { FakeGithub } from '../../test/fake-github'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { repository } from '../db/schema'
import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { providerChecksItem, readOf } from '../factory/doctor'
import { FakeSandbox, type Reply } from '../factory/fake-sandbox'
import { PROOF_STALE_MS, proofView } from '../factory/prove-checks'

import { ActionRefused } from './actions'
import {
  failStoppedProof,
  readProof,
  runProof,
  startProof,
  type ProofJob,
  type RunProofDeps,
  type StartProofDeps,
} from './prove'

const NAME = 'Paulo/App'
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const NOW = new Date('2026-11-13T12:00:00.000Z')
const LINT = { name: 'lint', command: 'npm run lint' }
const TEST = { name: 'test', command: 'npm test' }

let queued: ProofJob[] = []
let fake = new FakeGithub()

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query('truncate table repository restart identity cascade')
  await getDb().insert(repository).values({ fullName: NAME, enabled: true })
  queued = []
  fake = new FakeGithub()
  fake.repo(NAME).prepare()
})
afterAll(() => getStorageManager().dispose())

const starting = (now = NOW): StartProofDeps => ({
  db: getDb(),
  now: () => now,
  inTransaction: (work) =>
    getDb().transaction((tx) => work(tx as never, async (job) => void queued.push(job))),
})

type Script = (command: string) => Reply | undefined
const sandboxWith = (checks: Script = () => undefined) =>
  new FakeSandbox((command) =>
    command.includes('rev-parse HEAD') ? { stdout: `${SHA}\n` } : checks(command),
  )
const failing =
  (name: string, reply: Reply): Script =>
  (command) =>
    command.endsWith(name) ? reply : undefined

const running = (sandbox = sandboxWith(), over: Partial<RunProofDeps> = {}): RunProofDeps => ({
  db: getDb(),
  github: fake.appClient(),
  api: fake,
  sandbox,
  ...over,
})

const saved = async () =>
  (await getDb().select().from(repository).where(eq(repository.fullName, NAME)))[0]

/** Asks for a proof and runs its job, as the route and the worker do. */
async function prove(checks: (typeof TEST)[], sandbox = sandboxWith()) {
  await startProof(starting(), 'paulo/app', checks)
  await runProof(running(sandbox), queued.at(-1)!)
  return (await saved()).checksProof!
}

describe('checking the current integration head without saving', () => {
  const later = new Date(NOW.getTime() + 1000)
  async function dockerStatus() {
    const row = await saved()
    return providerChecksItem(
      readOf({
        checks: row.checks,
        proven: row.checksProven,
        provenSha: row.checksProvenSha,
        latest: row.checksProof,
        proofs: row.checksProofByProvider,
      }),
      'docker',
    ).status
  }

  it.each(['passed', 'failed', 'stopped', 'unrun'] as const)(
    'keeps the Docker diagnosis during and after a %s verification',
    async (outcome) => {
      fake.repo(NAME).log('workspace', [SHA])
      await startProof(starting(), NAME, [TEST])
      await runProof(running(sandboxWith(), { provider: 'docker' }), queued[0])
      expect(await dockerStatus()).toBe('ok')
      const afterProvider = new Date(Date.now() + 1000)
      const started = await startProof(starting(afterProvider), NAME, 'effective')
      expect(await readProof(getDb(), NAME, afterProvider)).toEqual(started)
      const during = await dockerStatus()
      const job = queued.at(-1)!
      if (outcome === 'stopped') {
        expect(await failStoppedProof(getDb(), job, 'stopped')).toBe(true)
      } else {
        if (outcome === 'unrun') fake.unreached.add(NAME)
        const sandbox =
          outcome === 'failed' ? sandboxWith(failing(TEST.command, { exitCode: 1 })) : sandboxWith()
        await runProof(running(sandbox, { provider: 'docker' }), job)
      }
      const result = await readProof(getDb(), NAME, afterProvider)
      expect(result?.verifyOnly).toBe(true)
      if (outcome === 'passed' || outcome === 'failed')
        expect(result?.results[0].status).toBe(outcome)
      else expect(result?.status).toBe('failed')
      expect([during, await dockerStatus()]).toEqual(['ok', 'ok'])
    },
  )

  it('replaces only the last verification and ignores late results after a new proposal', async () => {
    fake.repo(NAME).log('workspace', [SHA])
    const original = await prove([TEST])
    await verify()
    const second = await startProof(starting(new Date(later.getTime() + 1)), NAME, 'effective')
    expect((await saved()).checksProof).toEqual({ ...original, verification: second })
    expect(proofView((await saved()).checksProof, later)).toEqual(second)
    await expect(
      startProof(starting(new Date(later.getTime() + 2)), NAME, 'effective'),
    ).rejects.toThrow(/in progress/)
    const job = queued.at(-1)!
    const sandbox = sandboxWith()
    const create = sandbox.create.bind(sandbox)
    sandbox.create = async (spec) => {
      await startProof(starting(new Date(later.getTime() + 2)), NAME, [LINT])
      return create(spec)
    }
    await runProof(running(sandbox), job)
    expect(await failStoppedProof(getDb(), job, 'stopped')).toBe(false)
    expect(await readProof(getDb(), NAME, later)).toMatchObject({
      status: 'proving',
      checks: [LINT],
    })
  })

  async function verify(sandbox = sandboxWith(), over: Partial<RunProofDeps> = {}) {
    await startProof(starting(later), NAME, 'effective')
    await runProof(running(sandbox, over), queued.at(-1)!)
    return (await readProof(getDb(), NAME, later))!
  }

  it('leaves an active proposal and its job alone', async () => {
    const proposal = await startProof(starting(), NAME, [LINT])
    await expect(startProof(starting(), NAME, 'effective')).rejects.toThrow(/in progress/)
    expect((await saved()).checksProof).toEqual(proposal)
    expect(queued).toHaveLength(1)
  })

  it('rejects a proof if the saved checks change during verification', async () => {
    fake.repo(NAME).log('workspace', [SHA])
    const sandbox = sandboxWith()
    const create = sandbox.create.bind(sandbox)
    sandbox.create = async (spec) => {
      await getDb()
        .update(repository)
        .set({ checks: [LINT] })
      return create(spec)
    }
    expect(await verify(sandbox)).toMatchObject({ status: 'failed', saved: [] })
    expect((await saved()).checks).toEqual([LINT])
  })

  it('refuses ambiguous recipe results when two checks have the same name', async () => {
    fake.repo(NAME).log('workspace', [SHA])
    const proof = await verify(sandboxWith(), {
      fetchRecipe: async () => ({ checks: [TEST, { ...TEST, command: 'other' }], egress: [] }),
    })
    expect(proof.status).toBe('failed')
  })

  it('reruns previously proven checks and preserves the entire configuration on partial success', async () => {
    await prove([LINT])
    await getDb()
      .update(repository)
      .set({ checks: [LINT, TEST] })
    const before = await saved()
    fake.repo(NAME).log('workspace', [SHA])
    const proof = await verify(
      sandboxWith(failing(TEST.command, { exitCode: 1, stderr: 'This test deliberately fails.' })),
      { provider: 'docker' },
    )
    expect(proof).toMatchObject({
      status: 'done',
      sha: SHA,
      saved: [],
      checks: [LINT, TEST],
      results: [
        { ...LINT, status: 'passed' },
        { ...TEST, status: 'failed', output: 'This test deliberately fails.' },
      ],
    })
    expect(await saved()).toEqual({
      ...before,
      checksProof: { ...before.checksProof, verification: proof },
    })
  })

  it('runs the default when no checks are saved and leaves them unset', async () => {
    fake.repo(NAME).log('workspace', [SHA])
    const proof = await verify()
    expect(proof).toMatchObject({
      status: 'done',
      sha: SHA,
      results: [{ ...TEST, status: 'passed' }],
    })
    expect(await saved()).toMatchObject({ checks: null, checksProven: [], checksProvenSha: null })
  })

  it('runs the recipe before falling back to defaults', async () => {
    fake.repo(NAME).log('workspace', [SHA])
    const proof = await verify(sandboxWith(), {
      fetchRecipe: async () => ({ checks: [LINT], egress: [] }),
    })
    expect(proof).toMatchObject({ status: 'done', results: [{ ...LINT, status: 'passed' }] })
  })

  it('rejects successful results when the integration head moved during the checks', async () => {
    fake.repo(NAME).log('workspace', [SHA])
    const proof = await verify(
      sandboxWith((command) => {
        if (command.endsWith(TEST.command)) fake.repo(NAME).log('workspace', ['d'.repeat(40)])
        return undefined
      }),
    )
    expect(proof.status).toBe('failed')
    expect(proof.error).toMatch(/integration head/i)
  })
})

describe('asking for a proof', () => {
  it('records what was proposed and queues its job, with nothing saved yet', async () => {
    const proof = await startProof(starting(), 'paulo/app', [
      LINT,
      { ...TEST, command: ' npm test ' },
    ])

    const expected: ChecksProof = {
      fullName: NAME,
      kind: 'checks',
      status: 'proving',
      at: NOW.toISOString(),
      checks: [LINT, TEST],
      sha: null,
      limitMs: DEFAULT_CHECK_MS,
      results: [],
      saved: [],
      error: null,
    }
    expect(proof).toEqual(expected)
    expect(queued).toEqual([{ repository: NAME, at: NOW.toISOString(), kind: 'checks' }])
    expect(await saved()).toMatchObject({ checks: null, checksProof: expected })
  })

  it('records nothing when the job cannot be queued', async () => {
    const broken = {
      ...starting(),
      inTransaction: (async (work) =>
        getDb().transaction((tx) =>
          work(tx as never, async () => {
            throw new Error('queue is down')
          }),
        )) as StartProofDeps['inTransaction'],
    }

    await expect(startProof(broken, NAME, [TEST])).rejects.toThrow('queue is down')

    expect((await saved()).checksProof).toBeNull()
  })

  it('refuses a repository the factory does not know, no checks at all and a check that could not be saved', async () => {
    await expect(startProof(starting(), 'paulo/other', [TEST])).rejects.toThrow(ActionRefused)
    await expect(startProof(starting(), NAME, [])).rejects.toThrow(/at least one check/)
    await expect(
      startProof(starting(), NAME, [{ name: 'Not A Name', command: 'x' }]),
    ).rejects.toThrow(/is not a check name/)
    expect(queued).toEqual([])
  })
})

describe('a proof', () => {
  it('saves the checks that passed with the commit they were proven on', async () => {
    const proof = await prove([LINT, TEST])

    expect(proof).toMatchObject({ status: 'done', sha: SHA, saved: ['lint', 'test'], error: null })
    expect(proof.results.map((r) => [r.name, r.status])).toEqual([
      ['lint', 'passed'],
      ['test', 'passed'],
    ])
    const row = await saved()
    expect(row.checks).toEqual([LINT, TEST])
    expect(row.checksProvenSha).toBe(SHA)
    expect(row.checksProven.map((c) => [c.name, c.command, c.status])).toEqual([
      ['lint', 'npm run lint', 'passed'],
      ['test', 'npm test', 'passed'],
    ])
  })

  it('does not save a check that exits 1 on the base, and answers with its output', async () => {
    const proof = await prove(
      [LINT, TEST],
      sandboxWith(failing('npm test', { exitCode: 1, stderr: '1 test failed' })),
    )

    expect(proof).toMatchObject({ status: 'done', sha: SHA, saved: ['lint'] })
    expect(proof.results[1]).toMatchObject({
      name: 'test',
      status: 'failed',
      exitCode: 1,
      output: '1 test failed',
    })
    const row = await saved()
    expect(row.checks).toEqual([LINT])
    expect(row.checksProven.map((c) => c.name)).toEqual(['lint'])
  })

  it('leaves the saved checks as they were when nothing proposed passed', async () => {
    await prove([LINT])
    const before = await saved()

    const proof = await prove([TEST], sandboxWith(failing('npm test', { exitCode: 1 })))

    expect(proof).toMatchObject({ status: 'done', saved: [] })
    expect(await saved()).toMatchObject({
      checks: [LINT],
      checksProvenSha: SHA,
      checksProven: before.checksProven,
    })
  })

  it('reports a check cut at its limit as too slow, with its duration, and does not save it', async () => {
    const sandbox = sandboxWith()
    sandbox.backend.execute = async (command: string) => {
      const slow = command.endsWith('npm test')
      if (slow) await new Promise((resolve) => setTimeout(resolve, 15))
      return { stdout: `${SHA}\n`, stderr: '', exitCode: slow ? 124 : 0, timedOut: slow }
    }
    await startProof(starting(), NAME, [TEST])

    await runProof(running(sandbox, { checkMs: 10 }), queued[0])

    const { checksProof: proof, checks } = await saved()
    expect(proof).toMatchObject({ status: 'done', saved: [], limitMs: 10 })
    expect(proof!.results).toMatchObject([{ name: 'test', status: 'too_slow' }])
    expect(proof!.results[0].durationMs).toBeGreaterThanOrEqual(10)
    expect(checks).toBeNull()
  })

  it('records why it could not run, stops the sandbox and saves nothing', async () => {
    const sandbox = sandboxWith((command) => {
      if (command.endsWith('npm test')) throw new Error('the sandbox is gone')
      return undefined
    })

    const proof = await prove([TEST], sandbox)

    expect(proof).toMatchObject({
      status: 'failed',
      error: 'the sandbox is gone',
      results: [],
      saved: [],
    })
    expect(sandbox.stopped).toBe(1)
    expect((await saved()).checks).toBeNull()
  })

  it('records a repository the App no longer reaches as the reason', async () => {
    fake.unreached.add(NAME)

    const proof = await prove([TEST])

    expect(proof.status).toBe('failed')
    expect(proof.error).toMatch(/not installed/)
  })

  it('runs with the egress the owner set for the repository', async () => {
    await getDb()
      .update(repository)
      .set({ egress: ['api.example.com'] })
    const sandbox = sandboxWith()

    await prove([TEST], sandbox)

    expect(sandbox.specs[0].egress.map((rule) => rule.domain)).toContain('api.example.com')
  })

  it('does nothing for a proof a newer one replaced', async () => {
    await startProof(starting(), NAME, [LINT])
    await startProof(starting(new Date(NOW.getTime() + 1_000)), NAME, [TEST])
    const sandbox = sandboxWith()

    await runProof(running(sandbox), queued[0])

    expect(sandbox.specs).toEqual([])
    expect((await saved()).checksProof).toMatchObject({ status: 'proving', checks: [TEST] })
  })

  it('does not overwrite a newer proof asked for while it ran', async () => {
    await startProof(starting(), NAME, [LINT])
    const later = new Date(NOW.getTime() + 1_000)
    const sandbox = sandboxWith()
    const stop = sandbox.create.bind(sandbox)
    sandbox.create = async (spec) => {
      await startProof(starting(later), NAME, [TEST])
      return stop(spec)
    }

    await runProof(running(sandbox), queued[0])

    expect(await saved()).toMatchObject({
      checks: null,
      checksProof: { status: 'proving', at: later.toISOString(), checks: [TEST] },
    })
  })

  it('does nothing for a repository that is gone or a proof already finished', async () => {
    await prove([TEST])
    const sandbox = sandboxWith()

    await runProof(running(sandbox), queued[0])
    await runProof(running(sandbox), { repository: 'paulo/other', at: NOW.toISOString() })

    expect(sandbox.specs).toEqual([])
  })

  it('has the doctor examine the repository again once checks were saved, and only then', async () => {
    const examined: string[] = []
    const diagnose = async (name: string) => void examined.push(name)
    await startProof(starting(), NAME, [TEST])
    await runProof(
      running(sandboxWith(failing('npm test', { exitCode: 1 })), { diagnose }),
      queued[0],
    )
    expect(examined).toEqual([])

    await startProof(starting(), NAME, [TEST])
    await runProof(running(sandboxWith(), { diagnose }), queued[1])

    expect(examined).toEqual([NAME])
  })

  it('records the result for the provider it ran on, replaces that provider only, and has the doctor look again', async () => {
    const examined: string[] = []
    const diagnose = async (name: string) => void examined.push(name)
    const on = (provider: 'docker' | 'e2b', sandbox = sandboxWith()) =>
      running(sandbox, { provider, diagnose })
    await startProof(starting(), NAME, [LINT, TEST])
    await runProof(on('e2b'), queued[0])
    await startProof(starting(), NAME, [LINT, TEST])
    await runProof(on('docker', sandboxWith(failing('npm test', { exitCode: 1 }))), queued[1])

    const both = (await saved()).checksProofByProvider
    expect(both.e2b).toMatchObject({ sha: SHA, passed: ['lint', 'test'], failed: [] })
    expect(both.docker).toMatchObject({ sha: SHA, passed: ['lint'], failed: ['test'] })

    await startProof(starting(), NAME, [TEST])
    await runProof(on('docker'), queued[2])
    const replaced = (await saved()).checksProofByProvider
    expect(replaced.docker).toMatchObject({ passed: ['test'], failed: [] })
    expect(replaced.e2b).toEqual(both.e2b)
    // Each of the three proofs recorded a result, so the doctor looked each time.
    expect(examined).toHaveLength(3)
  })

  it('has the doctor look again when a provider result was recorded though no check passed', async () => {
    const examined: string[] = []
    await startProof(starting(), NAME, [TEST])
    await runProof(
      running(sandboxWith(failing('npm test', { exitCode: 1 })), {
        provider: 'docker',
        diagnose: async (name) => void examined.push(name),
      }),
      queued[0],
    )
    expect(examined).toEqual([NAME])
    expect((await saved()).checksProofByProvider.docker).toMatchObject({ failed: ['test'] })
  })

  it('keeps a result another provider recorded, merging in the database', async () => {
    await startProof(starting(), NAME, [TEST])
    await getDb()
      .update(repository)
      .set({
        checksProofByProvider: { e2b: { at: 'x', sha: null, passed: ['test'], failed: [] } },
      })
      .where(eq(repository.fullName, NAME))
    await runProof(running(sandboxWith(), { provider: 'docker' }), queued[0])
    const stored = (await saved()).checksProofByProvider
    expect(Object.keys(stored).sort()).toEqual(['docker', 'e2b'])
  })

  it('keeps the saved checks when the doctor cannot examine the repository afterwards', async () => {
    const diagnose = async () => {
      throw new Error('GitHub is down')
    }
    await startProof(starting(), NAME, [TEST])

    await expect(runProof(running(sandboxWith(), { diagnose }), queued[0])).rejects.toThrow(
      'GitHub is down',
    )

    expect(await saved()).toMatchObject({ checks: [TEST], checksProof: { status: 'done' } })
  })
})

describe('a proof of integration checks', () => {
  const E2E = { name: 'e2e', command: 'pnpm test:e2e' }
  /** The commands that ran a check: the ones that enter the checkout. */
  const ranChecks = (sandbox: FakeSandbox) =>
    sandbox.backend.commands.filter((c) => c.startsWith('cd ')).map((c) => c.split(' && ')[1])

  async function proveIntegration(checks: (typeof TEST)[], sandbox = sandboxWith()) {
    await startProof(starting(), NAME, checks, 'integration')
    await runProof(running(sandbox), queued.at(-1)!)
    return (await saved()).integrationChecksProof!
  }

  it('is queued with its kind and kept apart from the proof of the checks', async () => {
    const proof = await startProof(starting(), NAME, [E2E], 'integration')

    expect(proof.kind).toBe('integration')
    expect(queued).toEqual([{ repository: NAME, at: NOW.toISOString(), kind: 'integration' }])
    expect(await saved()).toMatchObject({
      checksProof: null,
      integrationChecksProof: { kind: 'integration', status: 'proving', checks: [E2E] },
    })
  })

  it('runs the repository checks first and saves only the integration checks that passed', async () => {
    await getDb()
      .update(repository)
      .set({ checks: [LINT] })
    const sandbox = sandboxWith()

    const proof = await proveIntegration([E2E], sandbox)

    expect(ranChecks(sandbox)).toEqual(['npm run lint', 'pnpm test:e2e'])
    expect(proof).toMatchObject({ kind: 'integration', status: 'done', sha: SHA, saved: ['e2e'] })
    expect(proof.setup?.map((r) => [r.name, r.status])).toEqual([['lint', 'passed']])
    expect(proof.results.map((r) => r.name)).toEqual(['e2e'])
    const row = await saved()
    expect(row).toMatchObject({
      integrationChecks: [E2E],
      integrationChecksProvenSha: SHA,
      checks: [LINT],
      checksProvenSha: null,
      checksProven: [],
      checksProof: null,
    })
    expect(row.integrationChecksProven.map((c) => [c.name, c.status])).toEqual([['e2e', 'passed']])
  })

  it('does not save an integration check that fails, nor anything of a setup check that fails', async () => {
    const sandbox = sandboxWith((command) =>
      command.endsWith('npm test') || command.endsWith('pnpm test:e2e')
        ? { exitCode: 1, stderr: 'broken' }
        : undefined,
    )

    const proof = await proveIntegration([E2E], sandbox)

    expect(proof).toMatchObject({ status: 'done', saved: [] })
    expect(proof.setup).toMatchObject([{ name: 'test', status: 'failed', output: 'broken' }])
    expect(await saved()).toMatchObject({
      checks: null,
      integrationChecks: [],
      integrationChecksProvenSha: null,
    })
  })

  it('leaves the integration checks untouched when the checks are proven', async () => {
    await proveIntegration([E2E])
    const before = await saved()

    await prove([TEST])

    const after = await saved()
    expect(after).toMatchObject({ checks: [TEST], checksProvenSha: SHA })
    expect(after.integrationChecks).toEqual([E2E])
    expect(after.integrationChecksProven).toEqual(before.integrationChecksProven)
    expect(after.integrationChecksProof).toEqual(before.integrationChecksProof)
  })

  it('does not overwrite a newer integration proof asked for while it ran', async () => {
    await startProof(starting(), NAME, [LINT], 'integration')
    const later = new Date(NOW.getTime() + 1_000)
    const sandbox = sandboxWith()
    const create = sandbox.create.bind(sandbox)
    sandbox.create = async (spec) => {
      await startProof(starting(later), NAME, [E2E], 'integration')
      return create(spec)
    }

    await runProof(running(sandbox), queued[0])

    expect(await saved()).toMatchObject({
      integrationChecks: [],
      integrationChecksProof: { status: 'proving', at: later.toISOString(), checks: [E2E] },
    })
  })

  it('is not stopped by a proof of the checks asked for while it ran', async () => {
    await startProof(starting(), NAME, [E2E], 'integration')
    const sandbox = sandboxWith()
    const create = sandbox.create.bind(sandbox)
    sandbox.create = async (spec) => {
      await startProof(starting(new Date(NOW.getTime() + 1_000)), NAME, [TEST])
      return create(spec)
    }

    await runProof(running(sandbox), queued[0])

    expect(await saved()).toMatchObject({
      integrationChecks: [E2E],
      integrationChecksProof: { status: 'done' },
      checksProof: { status: 'proving', checks: [TEST] },
    })
  })

  it('records why it could not run on the integration proof only', async () => {
    const sandbox = sandboxWith((command) =>
      command.includes('clone') ? { exitCode: 128, stderr: 'no such branch' } : undefined,
    )

    const proof = await proveIntegration([E2E], sandbox)

    expect(proof.status).toBe('failed')
    expect(proof.error).toBeTruthy()
    expect((await saved()).checksProof).toBeNull()
  })

  it('does not have the doctor examine the repository again', async () => {
    const examined: string[] = []
    await startProof(starting(), NAME, [E2E], 'integration')

    await runProof(
      running(sandboxWith(), { diagnose: async (name) => void examined.push(name) }),
      queued[0],
    )

    expect(examined).toEqual([])
    expect((await saved()).integrationChecks).toEqual([E2E])
  })

  it('is read by its kind, and an old job with no kind runs the proof of the checks', async () => {
    await startProof(starting(), NAME, [E2E], 'integration')
    await startProof(starting(), NAME, [TEST])

    expect((await readProof(getDb(), NAME, NOW, 'integration'))?.checks).toEqual([E2E])
    expect((await readProof(getDb(), NAME, NOW))?.checks).toEqual([TEST])

    await runProof(running(sandboxWith()), { repository: NAME, at: NOW.toISOString() })

    expect(await saved()).toMatchObject({
      checks: [TEST],
      integrationChecks: [],
      integrationChecksProof: { status: 'proving' },
    })
  })

  it('reads a proof stored before proofs had a kind as a proof of the checks', async () => {
    const old: StoredProof = await startProof(starting(), NAME, [TEST])
    delete old.kind
    await getDb().update(repository).set({ checksProof: old })

    expect((await readProof(getDb(), NAME, NOW))?.kind).toBe('checks')
  })
})

describe('reading the proof', () => {
  it('is null for a repository never proven and refuses one the factory does not know', async () => {
    expect(await readProof(getDb(), 'paulo/app', NOW)).toBeNull()
    await expect(readProof(getDb(), 'paulo/other', NOW)).rejects.toThrow(ActionRefused)
  })

  it('shows a proof whose job died as failed once no sandbox could still be running it', async () => {
    await startProof(starting(), NAME, [TEST])

    const fresh = await readProof(getDb(), NAME, new Date(NOW.getTime() + 60_000))
    const stale = await readProof(getDb(), NAME, new Date(NOW.getTime() + PROOF_STALE_MS + 1))

    expect(fresh?.status).toBe('proving')
    expect(stale?.status).toBe('failed')
  })
})

it('proves a new overlay check without adopting it and applies and undoes it through the panel', async () => {
  const db = getDb()
  await prove([TEST])
  fake.repo(NAME).log('workspace', [SHA])
  const view = () => overlayView(db, NAME)
  expect((await view()).proven).toEqual([])
  await startProof(starting(new Date(NOW.getTime() + 1000)), NAME, { overlay: [LINT] })
  await runProof(running(), queued.at(-1)!)
  const ready = await view()
  expect(ready.proven).toEqual([LINT])
  expect(ready.checks).toEqual([TEST])
  expect((await saved()).checksProven.map((c) => c.name)).toEqual(['test'])
  const submit = (body: object) =>
    changeOverlay(db, overlayAction.parse({ repository: NAME, ...body }), async () => {})
  const proposal = {
    action: 'propose',
    mode: 'trial',
    why: 'quality',
    evidence: ['task 3'],
    change: { kind: 'addCheck', ...ready.proven[0] },
  }
  expect(
    await submit({ ...proposal, change: { ...proposal.change, command: 'different' } }),
  ).toMatchObject({ state: 'refused' })
  const { id } = await submit(proposal)
  expect((await view()).checks).toEqual([TEST])
  await submit({ action: 'apply', id })
  expect(await view()).toMatchObject({ checks: [TEST, LINT], proven: [] })
  await submit({ action: 'undo', id })
  expect((await view()).checks).toEqual([TEST])
  expect((await saved()).checks).toEqual([TEST])
})

it('rejects failed and superseded overlay proofs at application', async () => {
  const db = getDb()
  await prove([TEST])
  fake.repo(NAME).log('workspace', [SHA])
  const request = async (time: number, sandbox: FakeSandbox) => {
    await startProof(starting(new Date(NOW.getTime() + time)), NAME, { overlay: [LINT] })
    await runProof(running(sandbox), queued.at(-1)!)
  }
  await request(1000, sandboxWith())
  const submit = (body: object) =>
    changeOverlay(db, overlayAction.parse({ repository: NAME, ...body }), async () => {})
  const { id } = await submit({
    action: 'propose',
    mode: 'trial',
    why: 'quality',
    evidence: [],
    change: { kind: 'addCheck', ...LINT },
  })
  await request(2000, sandboxWith(failing(LINT.command, { exitCode: 1 })))
  expect((await overlayView(db, NAME)).proven).toEqual([])
  await submit({ action: 'apply', id })
  expect((await overlayView(db, NAME)).history[0].state).toBe('refused')
  expect((await saved()).checks).toEqual([TEST])
})

it('rejects an overlay proof when the integration head moves during verification', async () => {
  await prove([TEST])
  fake.repo(NAME).log('workspace', [SHA])
  await startProof(starting(), NAME, { overlay: [LINT] })
  await runProof(
    running(
      sandboxWith((command) => {
        if (command.endsWith(LINT.command)) fake.repo(NAME).log('workspace', ['d'.repeat(40)])
        return undefined
      }),
    ),
    queued.at(-1)!,
  )
  expect(await overlayView(getDb(), NAME)).toMatchObject({
    proofStatus: 'failed',
    proven: [],
    checks: [TEST],
  })
})
