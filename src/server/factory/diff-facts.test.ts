import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  commit,
  divergedRepository,
  PLANNED_CHANGE,
  readsHistory,
  WEAKENED_TEST,
} from '../../test/diverged-repository'

import { FACTORY_REPOSITORY, heldForEvaluation } from '../evals/cases'

import { NO_CHANGE } from './change-size'
import { cutPatch, diffFacts, fetchIntegration, reviewBase, samePatch } from './diff-facts'
import { FakeBackend } from './fake-sandbox'
import { changedSinceCommand } from './review'

const plan = {
  files: [{ path: 'src/truncate.js', why: 'the function' }],
  order: [],
  risks: [],
  proof: [],
  outOfScope: [],
}
const issue = { labels: ['bug'], title: 'Add truncate', body: 'Write truncate(text, max).' }
const URL = 'https://github.com/acme/app.git'

/** The facts of the task branch of a real repository, the way a run reads them. */
function factsOf(repo: { dir: string; baseSha: string }) {
  const backend = new FakeBackend(readsHistory(repo.dir, repo.dir))
  return diffFacts(backend, repo.dir, { baseSha: repo.baseSha, plan, issue })
}

describe('diffFacts', () => {
  it('finds nothing in a branch behind the integration branch that changed only what it planned', async () => {
    const facts = await factsOf(divergedRepository({ behind: true }))

    expect(facts).toEqual({
      guards: [],
      unplanned: [],
      required: [],
      touched: ['src/truncate.js'],
      size: { ...NO_CHANGE, added: 1, files: 1, paths: ['src/truncate.js'] },
      gateScripts: [],
    })
  })

  it('measures the size of the change from where the branch meets the integration branch, not what that branch added since', async () => {
    const repo = divergedRepository({
      behind: true,
      branch: {
        ...PLANNED_CHANGE,
        'src/a.js': 'a\n'.repeat(40),
        'src/a.test.js': 'b\n'.repeat(10),
      },
    })

    const { size } = await factsOf(repo)

    expect(size).toEqual({
      added: 41,
      removed: 0,
      testAdded: 10,
      testRemoved: 0,
      files: 3,
      paths: ['src/a.js', 'src/a.test.js', 'src/truncate.js'],
    })
  })

  it('stores no lines for a change to a lockfile alone', async () => {
    const repo = divergedRepository({
      behind: false,
      branch: { 'pnpm-lock.yaml': 'lockfileVersion: 9\n'.repeat(30) },
    })

    const { size } = await factsOf(repo)

    expect(size).toEqual({ ...NO_CHANGE, paths: [] })
  })

  it('measures the new commit after a rework that removes half of the change', async () => {
    const repo = divergedRepository({
      behind: false,
      branch: { 'src/a.js': 'a\n'.repeat(40) },
    })
    commit(repo.dir, { 'src/a.js': 'a\n'.repeat(20) }, 'rework')

    const { size } = await factsOf(repo)

    expect(size.added).toBe(20)
  })

  it('blocks a change that commits an AWS key, with its file and line', async () => {
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP'
    const repo = divergedRepository({
      behind: true,
      branch: { ...PLANNED_CHANGE, 'src/config.js': `export const k = '${key}'\n` },
    })

    const facts = await factsOf(repo)

    expect(facts.guards).toEqual([
      expect.objectContaining({ severity: 'blocker', file: 'src/config.js:1' }),
    ])
  })

  it('blocks a lockfile that adds a high advisory, through the audit of the base and the head', async () => {
    const repo = divergedRepository({
      behind: true,
      branch: { ...PLANNED_CHANGE, 'pnpm-lock.yaml': 'lockfileVersion: 9\n' },
    })
    const history = readsHistory(repo.dir, repo.dir)
    const audit = (id: string[]) =>
      JSON.stringify({
        advisories: Object.fromEntries(
          id.map((x, i) => [
            i,
            { github_advisory_id: x, module_name: 'picomatch', severity: 'high' },
          ]),
        ),
      })
    const backend = new FakeBackend((command) =>
      command.includes('audit --json')
        ? {
            stdout: audit(command.includes('archive') ? [] : ['GHSA-new']),
            stderr: '',
            exitCode: 1,
          }
        : history(command),
    )

    const facts = await diffFacts(backend, repo.dir, { baseSha: repo.baseSha, plan, issue })

    expect(facts.guards).toEqual([
      expect.objectContaining({ severity: 'blocker', issue: expect.stringContaining('GHSA-new') }),
    ])
  })

  it('still reports what the branch itself did when the integration branch moved past it', async () => {
    const repo = divergedRepository({
      behind: true,
      branch: {
        ...PLANNED_CHANGE,
        'src/extra.js': 'export {}\n',
        'src/shared.test.js': WEAKENED_TEST,
      },
    })

    const facts = await factsOf(repo)

    expect(facts).toEqual({
      guards: [
        {
          severity: 'blocker',
          file: 'src/shared.test.js',
          issue: 'the change weakens a test that was there before it: it leaves 1 assertion fewer',
        },
      ],
      unplanned: ['src/extra.js', 'src/shared.test.js'],
      required: [],
      // Only what the branch itself changed, not what the integration branch did after it.
      touched: ['src/extra.js', 'src/shared.test.js', 'src/truncate.js'],
      size: {
        added: 2,
        removed: 0,
        testAdded: 0,
        testRemoved: 1,
        files: 3,
        paths: ['src/extra.js', 'src/shared.test.js', 'src/truncate.js'],
      },
      gateScripts: [],
    })
  })

  it('reads a first run from where its branch starts', async () => {
    const repo = divergedRepository({
      behind: false,
      branch: { ...PLANNED_CHANGE, 'package.json': '{"scripts":{"test":"true"}}\n' },
    })

    const facts = await factsOf(repo)

    expect(facts.guards).toEqual([
      {
        severity: 'blocker',
        file: 'package.json',
        issue:
          'the "test" script was changed (from "vitest run" to "true"); the checks now run something else',
      },
    ])
    expect(facts.unplanned).toEqual(['package.json'])
    expect(facts.gateScripts).toEqual([{ manifest: 'package.json', scripts: ['test'] }])
  })

  it('does not block the first package.json of a repository for its test script (#1549)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'empty-'))
    gitIn(dir, 'init', '-q', '-b', 'workspace')
    const baseSha = commit(dir, { 'README.md': '# meter\n' }, 'start')
    gitIn(dir, 'switch', '-q', '-c', 'factory/7')
    commit(
      dir,
      {
        'package.json':
          '{"scripts":{"test":"node --experimental-strip-types --test src/*.test.ts"}}\n',
        'src/meter.test.ts': "import test from 'node:test'\ntest('meters', () => {})\n",
      },
      'the task',
    )

    const facts = await factsOf({ dir, baseSha })

    expect(facts.guards.filter((guard) => guard.issue.includes('"test" script'))).toEqual([])
  })

  it('names a changed mutation script, and no script for a change of a dependency version (#831)', async () => {
    const manifest = (mutation: string, version: string) =>
      `${JSON.stringify({ scripts: { test: 'vitest run', mutation }, dependencies: { zod: version } })}\n`
    const base = divergedRepository({
      behind: false,
      branch: { 'package.json': manifest('stryker run', '4.0.0') },
    })
    const sha = (dir: string) =>
      spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
    const from = sha(base.dir)

    commit(base.dir, { 'package.json': manifest('true', '4.0.0') }, 'weaken the mutation gate')
    const weakened = await factsOf({ dir: base.dir, baseSha: from })
    expect(weakened.gateScripts).toEqual([{ manifest: 'package.json', scripts: ['mutation'] }])
    expect(weakened.guards).toEqual([])

    const bumped = divergedRepository({
      behind: false,
      branch: { 'package.json': manifest('stryker run', '4.0.0') },
    })
    const bumpedFrom = sha(bumped.dir)
    commit(bumped.dir, { 'package.json': manifest('stryker run', '4.1.0') }, 'bump zod')
    expect((await factsOf({ dir: bumped.dir, baseSha: bumpedFrom })).gateScripts).toEqual([])
  })

  it('names the keys a gate or pnpm reads that a manifest changes, and none for a dependency version (#977)', async () => {
    const before = {
      scripts: { test: 'vitest run' },
      dependencies: { zod: '4.0.0' },
      pnpm: { overrides: { a: '1', b: '2' } },
    }
    const sha = (dir: string) =>
      spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
    const after = async (manifest: object) => {
      const repo = divergedRepository({
        behind: false,
        branch: { 'package.json': `${JSON.stringify(before)}\n` },
      })
      const from = sha(repo.dir)
      commit(repo.dir, { 'package.json': `${JSON.stringify(manifest)}\n` }, 'change the manifest')
      return (await factsOf({ dir: repo.dir, baseSha: from })).gateScripts
    }

    expect(
      await after({ ...before, prettier: { semi: true }, packageManager: 'pnpm@10.0.0' }),
    ).toEqual([{ manifest: 'package.json', scripts: [], keys: ['prettier', 'packageManager'] }])
    expect(await after({ ...before, dependencies: { zod: '4.1.0' } })).toEqual([])
    expect(await after({ ...before, resolutions: { zod: '4.1.0' } })).toEqual([
      { manifest: 'package.json', scripts: [], keys: ['resolutions'] },
    ])
    // The same overrides in another order are the same configuration.
    expect(await after({ ...before, pnpm: { overrides: { b: '2', a: '1' } } })).toEqual([])
  })

  it('names the install scripts a workspace manifest adds, and holds one whose path it will not hand to a shell', async () => {
    const repo = divergedRepository({
      behind: false,
      branch: {
        'desktop/package.json': '{"scripts":{"build":"esbuild","postinstall":"rm -rf quality"}}\n',
        'packages/agents/package.json': '{"version":"16.6.0"}\n',
        'odd dir/package.json': '{}\n',
      },
    })

    const facts = await factsOf(repo)

    expect(facts.gateScripts).toEqual([
      { manifest: 'desktop/package.json', scripts: ['postinstall'] },
      { manifest: 'odd dir/package.json', scripts: [] },
    ])
  })

  it('holds a touched manifest unread when git shows it on neither side', async () => {
    const repo = divergedRepository({
      behind: false,
      branch: {
        'package.json': '{"scripts":{"test":"vitest run"},"dependencies":{"zod":"4.1.0"}}\n',
        'desktop/package.json': '{}\n',
      },
    })
    const reads = readsHistory(repo.dir, repo.dir)
    const backend = new FakeBackend((command) =>
      command.includes(' show ') && command.includes('package.json')
        ? { exitCode: 128, stdout: '', stderr: 'fatal: bad object' }
        : reads(command),
    )

    const facts = await diffFacts(backend, repo.dir, { baseSha: repo.baseSha, plan, issue })

    expect(facts.gateScripts).toEqual([
      { manifest: 'desktop/package.json', scripts: [] },
      { manifest: 'package.json', scripts: [] },
    ])
  })

  it('lists no file outside a plan when there is no plan', async () => {
    const repo = divergedRepository({ behind: false, branch: { 'src/extra.js': 'export {}\n' } })
    const backend = new FakeBackend(readsHistory(repo.dir, repo.dir))

    const facts = await diffFacts(backend, repo.dir, {
      baseSha: repo.baseSha,
      plan: undefined,
      issue,
    })

    expect(facts.unplanned).toEqual([])
  })

  describe('after a factory check failed on an earlier commit of the task', () => {
    const CHANGESET = '.changeset/quiet-pens-wave.md'
    const check = { name: 'changeset', command: 'pnpm exec changeset status' }
    const failure = 'error Some packages have been changed but no changesets were found.'

    const NAMED = '---\n"app": patch\n---\n\nAdds truncate.\n'

    /** A task whose first commit failed the check and whose second added a changeset and a file. */
    function repaired(changeset = NAMED) {
      const repo = divergedRepository({ behind: false })
      const headSha = commit(
        repo.dir,
        { [CHANGESET]: changeset, 'src/extra.js': 'export {}\n', 'package.json': '{}\n' },
        'add a changeset',
      )
      const backend = new FakeBackend(readsHistory(repo.dir, repo.dir))
      return { repo, headSha, backend }
    }

    it('does not take an empty changeset as what a check required: it stays outside the plan', async () => {
      const { repo, headSha, backend } = repaired('---\n---\n\nA private app changed.\n')

      const facts = await diffFacts(backend, repo.dir, {
        baseSha: repo.baseSha,
        plan,
        issue,
        checkRuns: [
          { ...check, sha: repo.taskSha, passed: false, output: failure },
          { ...check, sha: headSha, passed: true, output: '' },
        ],
      })

      expect(facts.unplanned).toEqual([CHANGESET, 'package.json'])
      expect(facts.required.map((r) => r.files)).toEqual([['src/extra.js']])
    })

    it('does not take a changeset whose name it will not hand to a shell as required', async () => {
      const odd = '.changeset/$(id).md'
      const repo = divergedRepository({ behind: false })
      const headSha = commit(repo.dir, { [odd]: NAMED }, 'add a changeset')
      const backend = new FakeBackend(readsHistory(repo.dir, repo.dir))

      const facts = await diffFacts(backend, repo.dir, {
        baseSha: repo.baseSha,
        plan,
        issue,
        checkRuns: [
          { ...check, sha: repo.taskSha, passed: false, output: failure },
          { ...check, sha: headSha, passed: true, output: '' },
        ],
      })

      expect(facts.unplanned).toEqual([odd])
      expect(facts.required.map((r) => r.files)).toEqual([[]])
      expect(backend.commands.some((c) => c.includes('$(id)'))).toBe(false)
    })

    it('does not list a file added between the failed check and the passing one', async () => {
      const { repo, headSha, backend } = repaired()

      const facts = await diffFacts(backend, repo.dir, {
        baseSha: repo.baseSha,
        plan,
        issue,
        checkRuns: [
          { ...check, sha: repo.taskSha, passed: false, output: failure },
          { ...check, sha: headSha, passed: true, output: '' },
        ],
      })

      // `package.json` was there before: changing it is still outside the plan.
      expect(facts.unplanned).toEqual(['package.json'])
      expect(facts.required).toEqual([
        {
          ...check,
          error: failure,
          failedSha: repo.taskSha,
          passedSha: headSha,
          files: [CHANGESET, 'src/extra.js'],
        },
      ])
    })

    it('keeps every guard on what the repairing commit changed', async () => {
      const repo = divergedRepository({ behind: false })
      const headSha = commit(repo.dir, { 'package.json': '{"scripts":{"test":"true"}}\n' }, 'fix')
      const backend = new FakeBackend(readsHistory(repo.dir, repo.dir))

      const facts = await diffFacts(backend, repo.dir, {
        baseSha: repo.baseSha,
        plan,
        issue,
        checkRuns: [
          { ...check, sha: repo.taskSha, passed: false, output: failure },
          { ...check, sha: headSha, passed: true, output: '' },
        ],
      })

      expect(facts.guards.map((g) => g.file)).toEqual(['package.json'])
    })

    it('lists every file outside the plan, as before, when the checks never failed', async () => {
      const { repo, headSha, backend } = repaired()

      const facts = await diffFacts(backend, repo.dir, {
        baseSha: repo.baseSha,
        plan,
        issue,
        checkRuns: [
          { ...check, sha: repo.taskSha, passed: true, output: '' },
          { ...check, sha: headSha, passed: true, output: '' },
        ],
      })

      expect(facts.unplanned).toEqual([CHANGESET, 'package.json', 'src/extra.js'])
      expect(facts.required).toEqual([])
      expect(backend.commands.some((c) => c.includes('rev-list'))).toBe(false)
    })

    it('ignores a failure on a commit that is not part of the change', async () => {
      const { repo, headSha, backend } = repaired()

      const facts = await diffFacts(backend, repo.dir, {
        baseSha: repo.baseSha,
        plan,
        issue,
        checkRuns: [
          { ...check, sha: repo.baseSha, passed: false, output: failure },
          { ...check, sha: headSha, passed: true, output: '' },
        ],
      })

      expect(facts.required).toEqual([])
      expect(facts.unplanned).toEqual([CHANGESET, 'package.json', 'src/extra.js'])
    })
  })
})

/** Runs git in `dir` with a fixed identity, and answers what it printed. */
function gitIn(dir: string, ...args: string[]): string {
  const run = spawnSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8' },
  )
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`)
  return run.stdout.trim()
}

/**
 * A clone whose task branch was cut from `workspace` at W1 and then merged `origin/workspace` at W2, which
 * another task's `src/x.ts` reached after the clone. `baseSha` is W1, the head the run cloned.
 */
function branchThatMergedAMovedBase(
  merge: (dir: string) => void = (dir) =>
    gitIn(dir, 'merge', '-q', '--no-edit', 'origin/workspace'),
): { dir: string; origin: string; baseSha: string; approved: string; head: string } {
  const origin = mkdtempSync(join(tmpdir(), 'origin-'))
  gitIn(origin, 'init', '-q', '-b', 'workspace')
  const baseSha = commit(origin, { 'src/shared.js': 'export {}\n' }, 'W1')
  const dir = mkdtempSync(join(tmpdir(), 'clone-'))
  gitIn(dir, 'clone', '-q', '-b', 'workspace', origin, '.')
  gitIn(dir, 'switch', '-q', '-c', 'factory/7')
  const approved = commit(dir, PLANNED_CHANGE, 'the task')
  commit(origin, { 'src/x.ts': 'export const x = 1\n' }, 'W2: another task')
  gitIn(dir, 'fetch', '-q', 'origin', 'workspace')
  merge(dir)
  return { dir, origin, baseSha, approved, head: gitIn(dir, 'rev-parse', 'HEAD') }
}

/** A backend that runs every git command addressed to `dir` there, as the sandbox would. */
const gitBackend = (dir: string) =>
  new FakeBackend((command) => {
    const run = spawnSync('sh', ['-c', command], { encoding: 'utf8', cwd: dir })
    return { stdout: run.stdout, stderr: run.stderr, exitCode: run.status ?? 1 }
  })

describe('reviewBase', () => {
  it('measures the change from the integration branch it fetches, so a file another task merged in is not listed', async () => {
    const repo = branchThatMergedAMovedBase()
    const backend = gitBackend(repo.dir)

    const stale = await diffFacts(backend, repo.dir, { baseSha: repo.baseSha, plan, issue })
    const base = await reviewBase(backend, repo.dir, {
      baseSha: repo.baseSha,
      integration: 'workspace',
      url: repo.origin,
    })
    const facts = await diffFacts(backend, repo.dir, { baseSha: base, plan, issue })

    // From the head the run cloned, the other task's file looks like this task's change.
    expect(stale.unplanned).toEqual(['src/x.ts'])
    expect(facts.touched).toEqual(['src/truncate.js'])
    expect(facts.unplanned).toEqual([])
  })

  it('fetches only inside the credential window, and reads the merge base after it closed', async () => {
    const state = { on: false }
    const backend = new FakeBackend(() => ({ stdout: `${'c'.repeat(40)}\n` }))
    const ran: { command: string; on: boolean }[] = []
    const execute = backend.execute.bind(backend)
    backend.execute = async (command: string) => {
      ran.push({ command, on: state.on })
      return execute(command)
    }
    const online = async <T>(step: () => Promise<T>) => {
      state.on = true
      try {
        return await step()
      } finally {
        state.on = false
      }
    }

    await reviewBase(backend, '/w', { baseSha: 'abc', integration: 'workspace', url: URL, online })
    await samePatch(backend, '/w', {
      integration: 'workspace',
      url: URL,
      online,
      approved: 'a'.repeat(40),
      head: 'b'.repeat(40),
    })

    expect(ran.filter(({ on }) => on).map(({ command }) => / fetch /.test(command))).toEqual([
      true,
      true,
    ])
    expect(ran.some(({ command, on }) => !on && / patch-id /.test(command))).toBe(true)
    expect(ran.some(({ command, on }) => !on && / merge-base /.test(command))).toBe(true)
  })

  it('fetches from the URL it is given, whatever remote and rewrite the checkout configures', async () => {
    const repo = branchThatMergedAMovedBase()
    const decoy = mkdtempSync(join(tmpdir(), 'decoy-'))
    gitIn(decoy, 'init', '-q', '--bare', '-b', 'workspace')
    gitIn(repo.dir, 'config', 'remote.origin.url', decoy)
    gitIn(repo.dir, 'config', `url.${decoy}.insteadOf`, repo.origin)
    commit(repo.origin, { 'src/y.ts': 'export const y = 1\n' }, 'W3')
    const moved = gitIn(repo.origin, 'rev-parse', 'HEAD')

    await reviewBase(gitBackend(repo.dir), repo.dir, {
      baseSha: repo.baseSha,
      integration: 'workspace',
      url: repo.origin,
    })

    expect(gitIn(repo.dir, 'rev-parse', 'FETCH_HEAD')).toBe(moved)
  })

  it('keeps the base the run cloned when the fetched head has no common commit with the work', async () => {
    const backend = new FakeBackend(() => ({ stdout: '' }))

    expect(
      await reviewBase(backend, '/w', { baseSha: 'abc', integration: 'workspace', url: URL }),
    ).toBe('abc')
  })

  it('refuses an integration branch name a shell would read as more than a name', async () => {
    const backend = new FakeBackend(() => ({}))

    await expect(
      reviewBase(backend, '/w', { baseSha: 'abc', integration: 'workspace; rm -rf /', url: URL }),
    ).rejects.toThrow('not a plain branch name')
    expect(backend.commands).toEqual([])
  })
})

describe('fetchIntegration (#1072)', () => {
  /** A clone of `workspace`, after which the integration branch moved on GitHub. */
  function cloneThenMove() {
    const origin = mkdtempSync(join(tmpdir(), 'origin-'))
    gitIn(origin, 'init', '-q', '-b', 'workspace')
    const cloned = commit(origin, { 'src/shared.js': 'export {}\n' }, 'W1')
    const dir = mkdtempSync(join(tmpdir(), 'clone-'))
    gitIn(dir, 'clone', '-q', '-b', 'workspace', origin, '.')
    gitIn(dir, 'switch', '-q', '-c', 'factory/7')
    commit(origin, { 'src/x.ts': 'export const x = 1\n' }, 'W2: another task')
    return { dir, origin, cloned, moved: gitIn(origin, 'rev-parse', 'HEAD') }
  }

  it('moves origin/<integration> to the fetched commit, as FETCH_HEAD, after the branch moved since the clone', async () => {
    const repo = cloneThenMove()
    expect(gitIn(repo.dir, 'rev-parse', 'refs/remotes/origin/workspace')).toBe(repo.cloned)

    await fetchIntegration(gitBackend(repo.dir), repo.dir, {
      integration: 'workspace',
      url: repo.origin,
    })

    expect(gitIn(repo.dir, 'rev-parse', 'FETCH_HEAD')).toBe(repo.moved)
    expect(gitIn(repo.dir, 'rev-parse', 'refs/remotes/origin/workspace')).toBe(repo.moved)
  })

  it('follows an integration branch that was rewritten, as a remote-tracking ref does', async () => {
    const repo = cloneThenMove()
    const fetch = () =>
      fetchIntegration(gitBackend(repo.dir), repo.dir, {
        integration: 'workspace',
        url: repo.origin,
      })
    await fetch()
    gitIn(repo.origin, 'reset', '-q', '--hard', repo.cloned)
    const forced = commit(repo.origin, { 'src/z.ts': 'export const z = 1\n' }, 'W2 rewritten')

    await fetch()

    expect(gitIn(repo.dir, 'rev-parse', 'refs/remotes/origin/workspace')).toBe(forced)
  })

  it('runs only the fetch with the credential on', async () => {
    const repo = cloneThenMove()
    const backend = gitBackend(repo.dir)
    const state = { on: false }
    const ran: { command: string; on: boolean }[] = []
    const execute = backend.execute.bind(backend)
    backend.execute = async (command: string) => {
      ran.push({ command, on: state.on })
      return execute(command)
    }
    const online = async <T>(step: () => Promise<T>) => {
      state.on = true
      try {
        return await step()
      } finally {
        state.on = false
      }
    }

    await fetchIntegration(backend, repo.dir, {
      integration: 'workspace',
      url: repo.origin,
      online,
    })

    expect(
      ran.filter(({ on }) => on).map(({ command }) => / fetch -q origin /.test(command)),
    ).toEqual([true])
    expect(ran.filter(({ on }) => !on).length).toBeGreaterThan(0)
  })
})

describe('what a later review reads as changed since the earlier one', () => {
  it('is the rework of the task, without what a merge of the integration branch brought in', async () => {
    const repo = branchThatMergedAMovedBase((dir) => {
      gitIn(dir, 'merge', '-q', '--no-edit', 'origin/workspace')
      commit(dir, { 'src/rework.js': 'export const rework = 1\n' }, 'address feedback')
    })
    const backend = gitBackend(repo.dir)
    const base = await reviewBase(backend, repo.dir, {
      baseSha: repo.baseSha,
      integration: 'workspace',
      url: repo.origin,
    })
    const inRepo = (command: string) =>
      spawnSync('sh', ['-c', command], { encoding: 'utf8', cwd: repo.dir }).stdout

    const since = inRepo(changedSinceCommand(repo.approved, base))

    expect(since).toContain('src/rework.js')
    expect(since).not.toContain('src/x.ts')
    // The plain diff between the two commits holds the other task's file the merge brought in.
    expect(inRepo(`git diff ${repo.approved} HEAD`)).toContain('src/x.ts')
  })
})

describe('samePatch', () => {
  it('finds the task patch unchanged by a clean merge of the integration branch', async () => {
    const repo = branchThatMergedAMovedBase()

    const same = await samePatch(gitBackend(repo.dir), repo.dir, {
      integration: 'workspace',
      url: repo.origin,
      approved: repo.approved,
      head: repo.head,
    })

    expect(same).toBe(true)
  })

  it('finds the task patch changed when the merge changed only the indentation of what the task wrote (#872)', async () => {
    const repo = branchThatMergedAMovedBase((dir) => {
      gitIn(dir, 'merge', '-q', '--no-edit', '--no-commit', 'origin/workspace')
      commit(dir, { 'src/truncate.js': '    export const truncate = (t) => t\n' }, 'merge')
    })

    const same = await samePatch(gitBackend(repo.dir), repo.dir, {
      integration: 'workspace',
      url: repo.origin,
      approved: repo.approved,
      head: repo.head,
    })

    expect(same).toBe(false)
  })

  it('finds the task patch changed when the merge also changed what the task wrote', async () => {
    const repo = branchThatMergedAMovedBase((dir) => {
      gitIn(dir, 'merge', '-q', '--no-edit', '--no-commit', 'origin/workspace')
      commit(
        dir,
        { 'src/truncate.js': 'export const truncate = (t, max) => t.slice(0, max)\n' },
        'merge',
      )
    })

    const same = await samePatch(gitBackend(repo.dir), repo.dir, {
      integration: 'workspace',
      url: repo.origin,
      approved: repo.approved,
      head: repo.head,
    })

    expect(same).toBe(false)
  })

  it('never finds two empty patches the same', async () => {
    const backend = new FakeBackend(() => ({ stdout: '' }))

    const same = await samePatch(backend, '/w', {
      integration: 'workspace',
      url: URL,
      approved: 'a'.repeat(40),
      head: 'b'.repeat(40),
    })

    expect(same).toBe(false)
  })

  it('refuses a commit that is not a hash, before any shell', async () => {
    const backend = new FakeBackend(() => ({}))

    await expect(
      samePatch(backend, '/w', {
        integration: 'workspace',
        url: URL,
        approved: 'HEAD; rm -rf /',
        head: 'b'.repeat(40),
      }),
    ).rejects.toThrow('not a commit hash')
    expect(backend.commands).toEqual([])
  })
})

/** A repository whose task branch moves or adds files on top of `start`, the way a builder's commit would. */
function changedRepository(start: Record<string, string>, change: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'renamed-'))
  const git = (...args: string[]) =>
    spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).stdout.trim()
  git('init', '-q', '-b', 'workspace')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  commit(dir, start, 'start')
  const baseSha = git('rev-parse', 'HEAD')
  git('switch', '-q', '-c', 'factory/7')
  change(dir)
  git('add', '-A')
  git('commit', '-q', '-m', 'the task')
  return { dir, baseSha }
}

const moved = (from: string, to: string) => (dir: string) => {
  spawnSync('git', ['-C', dir, 'mv', from, to])
}

describe('diffFacts on renames and quoted paths (#866)', () => {
  const WORKFLOW = 'on: push\njobs: {}\n'
  const TEST = "it('keeps short text', () => {\n  expect(1).toBe(1)\n})\n"

  it('blocks a file renamed out of .github/, by the path it had there', async () => {
    const repo = changedRepository({ '.github/workflows/ci.yml': WORKFLOW }, (dir) => {
      spawnSync('mkdir', ['-p', join(dir, 'docs')])
      moved('.github/workflows/ci.yml', 'docs/ci.yml')(dir)
    })

    const facts = await factsOf(repo)

    expect(facts.guards).toContainEqual({
      severity: 'blocker',
      file: '.github/workflows/ci.yml',
      issue: 'the change touches .github/',
    })
    expect(facts.touched).toEqual(['.github/workflows/ci.yml', 'docs/ci.yml'])
  })

  it('reports a test file renamed to a name that is not a test as deleted', async () => {
    const repo = changedRepository(
      { 'src/foo.test.ts': TEST },
      moved('src/foo.test.ts', 'src/foo.ts'),
    )

    const { guards } = await factsOf(repo)

    expect(guards).toContainEqual({
      severity: 'major',
      file: 'src/foo.test.ts',
      issue: 'a test file was deleted',
    })
  })

  it('keeps only minor guards for a deleted test file the owner waived, so nothing blocks the review (#1642)', async () => {
    const repo = changedRepository(
      { 'tests/preflight.sh': 'exit 0\n', 'README.md': 'r\n' },
      (dir) => {
        spawnSync('git', ['-C', dir, 'rm', '-q', 'tests/preflight.sh'])
      },
    )
    const backend = new FakeBackend(readsHistory(repo.dir, repo.dir))

    const waived = await diffFacts(backend, repo.dir, {
      baseSha: repo.baseSha,
      plan,
      issue,
      waivers: [{ path: 'tests/preflight.sh', questionId: 20 }],
    })
    const unwaived = await factsOf(repo)

    expect(waived.guards.map((g) => [g.severity, g.file])).toEqual([
      ['minor', 'tests/preflight.sh'],
    ])
    expect(unwaived.guards.map((g) => [g.severity, g.file])).toEqual([
      ['major', 'tests/preflight.sh'],
    ])
  })

  it('does not call a test renamed to another test deleted', async () => {
    const repo = changedRepository(
      { 'src/foo.test.ts': TEST },
      moved('src/foo.test.ts', 'src/bar.test.ts'),
    )

    const { guards } = await factsOf(repo)

    expect(guards.filter((g) => g.issue === 'a test file was deleted')).toEqual([])
  })

  it('blocks a path with a non-ASCII character under .github/, as it is written', async () => {
    const path = '.github/workflows/publicação.yml'
    const repo = changedRepository({ 'README.md': 'r\n' }, (dir) => commitless(dir, path, WORKFLOW))

    const facts = await factsOf(repo)

    expect(facts.guards).toContainEqual({
      severity: 'blocker',
      file: path,
      issue: 'the change touches .github/',
    })
    expect(facts.touched).toEqual([path])
  })

  it('holds a path with a non-ASCII character under src/server/agents/ for evaluation', async () => {
    const path = 'src/server/agents/prompts/revisão.ts'
    const repo = changedRepository({ 'README.md': 'r\n' }, (dir) =>
      commitless(dir, path, 'export const p = 1\n'),
    )

    const { touched } = await factsOf(repo)

    expect(heldForEvaluation(FACTORY_REPOSITORY, touched)).toEqual([path])
  })
})

/** Writes a file into the work tree, for `changedRepository` to commit. */
function commitless(dir: string, path: string, content: string) {
  spawnSync('mkdir', ['-p', join(dir, path, '..')])
  writeFileSync(join(dir, path), content)
}

describe('cutPatch', () => {
  const file = (name: string, size: number) =>
    `diff --git a/${name} b/${name}\n+++ b/${name}\n+${'x'.repeat(size)}\n`

  it('leaves a patch under the limit alone', () => {
    expect(cutPatch(file('a.ts', 5), 1000)).toBe(file('a.ts', 5))
  })

  it('cuts at a file boundary and names every file left out', () => {
    const cut = cutPatch(file('a.ts', 50) + file('b.ts', 500) + file('c.ts', 5), 200)
    expect(cut).toContain('diff --git a/a.ts')
    expect(cut).not.toContain(
      'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'.repeat(2),
    )
    expect(cut).toContain('read these files with read_file: b.ts, c.ts')
  })

  it('names a first file that is cut inside', () => {
    expect(cutPatch(file('big.ts', 500) + file('c.ts', 5), 100)).toContain(
      'big.ts (cut inside), c.ts',
    )
  })
})
