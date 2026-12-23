import { shellEscapePosix } from 'loopzero-agents/sandbox'
import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { uploadChangesetCheck } from '../factory/changeset-check'
import { TEST_FILE } from '../factory/test-weakening'
import type { EvalCase } from './cases'
import type { CaseResult } from './compare'
import {
  checkout,
  command,
  isolated,
  silent,
  type Delivery,
  type Environment,
} from './evaluation-sandbox'

export function unmeasured(c: EvalCase, reason: string): CaseResult {
  return {
    id: c.id,
    passed: false,
    reason,
    cause: 'environment',
    durationMs: 0,
    costUsd: 0,
    attempts: 0,
    reviewRounds: 0,
    reachedVerdict: false,
  }
}

const dir = '/tmp/judge'
const git = 'git -C ' + dir + ' '
const controls =
  /(^|\/)(\.gitattributes|package-lock\.json|package\.json|\.npmrc|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.pnpmfile\..*|(?:vitest|vite|jest|turbo|tsconfig)(?:\..*)?)$/

// The historical spec must see the actual CommonJS exports. In particular a
// callable proxy cannot reproduce identity, reflection or Function#toString.
// Run the spec in a restricted child and compare its primitive assertion
// operands independently here. Only a synchronous return closes the record.
const referenceRunner = String.raw`
'use strict'
const { spawnSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const spec = resolve(process.argv[2])
const files = JSON.parse(readFileSync(__dirname + '/implementation.json', 'utf8')).map(p => resolve(p))
const source = readFileSync(0, 'utf8')
const tag = require('node:crypto').randomUUID()

function observe() {
  'use strict'
  const { readFileSync, writeSync } = require('node:fs')
  const { dirname, resolve } = require('node:path')
  const { source, spec, files, tag } = JSON.parse(readFileSync(0, 'utf8'))
  const run = require('node:vm').compileFunction(source, ['require'], {filename:spec})
  const allowed = files.includes.bind(files)
  const base = dirname(spec)
  const encode = JSON.stringify, finite = Number.isFinite, is = Object.is
  let imported = false, invalid = false, records = ''
  function unsupported() {
    invalid = true
    throw Error('unsupported reference check')
  }
  function scalar(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
        (finite(value) && !is(value, -0))) return encode(value)
    unsupported()
  }
  // Capture the assertion definitions before any implementation is loaded.
  // No object supplied by a module is serialized or given a toJSON hook.
  const assertions = Object.create(null)
  for (const name of ['assert','node:assert','node:assert/strict','assert/strict']) {
    const checks = Object.create(null)
    for (const key of ['strictEqual','deepStrictEqual','equal','deepEqual','ok','notStrictEqual']) {
      const check = require(name)[key]
      const prefix = '[' + encode(name) + ',' + encode(key) + ','
      checks[key] = (actual, expected) => {
        const args = scalar(actual) + (key === 'ok' ? '' : ',' + scalar(expected))
        records += (records ? ',' : '') + prefix + args + ']'
        if (records.length > 60000) unsupported()
        check(actual, expected)
      }
    }
    assertions[name] = Object.freeze(checks)
  }
  function load(name) {
    if (typeof name !== 'string') unsupported()
    if (assertions[name]) return assertions[name]
    const file = resolve(base, name)
    if (name[0] !== '.' || !allowed(file)) unsupported()
    imported = true
    return require(file)
  }
  // A synchronous return cannot certify callbacks that are still pending.
  const hook = require('node:async_hooks').createHook({ init() { invalid = true } })
  hook.enable()
  let returned = false
  try {
    const result = run(load)
    if (result !== undefined) unsupported()
    returned = true
  } finally {
    hook.disable()
    // A throw may report a failed assertion, never a completed spec. An
    // early process.exit skips this block altogether. Ignore stdout and stderr.
    if (imported && records && !invalid)
      writeSync(3, tag + (returned ? 'complete' : 'threw') + '[' + records + ']')
  }
}
// The assertion recorder itself changes require and assert. Also require a
// normal return from the original entry point, without either substitution.
function native() {
  'use strict'
  const { readFileSync, writeSync } = require('node:fs')
  const tag = readFileSync(0, 'utf8')
  const spec = process.argv[1]
  const { AssertionError } = require('node:assert')
  try {
    require('node:module').runMain(spec)
    if (require.cache[spec]?.loaded) writeSync(3, tag + 'complete')
  } catch (error) {
    if (error instanceof AssertionError) writeSync(3, tag + 'failed')
    else throw error
  }
}
function invoke(fn, paths, input) {
  return spawnSync(process.execPath, [
    '--permission', ...paths.map(p => '--allow-fs-read=' + p), '-e', '(' + fn + ')()', spec
  ], {env:{}, input, stdio:['pipe','ignore','ignore','pipe'],
      timeout:60000, killSignal:'SIGKILL', maxBuffer:65536})
}
const child = invoke(observe, files, JSON.stringify({spec, source, files, tag}))
const reply = child.output?.[3]?.toString()
function judge() {
  if (child.error || child.signal || !reply) return
  const complete = reply.startsWith(tag + 'complete[')
  if (!complete && !reply.startsWith(tag + 'threw[')) return
  const records = JSON.parse(reply.slice(tag.length + (complete ? 8 : 5)))
  if (!Array.isArray(records) || !records.length) return
  for (const record of records) {
    if (!Array.isArray(record)) return
    const [name, key, ...args] = record
    if (!['assert','node:assert','node:assert/strict','assert/strict'].includes(name) ||
        !['strictEqual','deepStrictEqual','equal','deepEqual','ok','notStrictEqual'].includes(key) ||
        args.length !== (key === 'ok' ? 1 : 2) ||
        args.some(v => v !== null && typeof v === 'object')) return
    const assert = name.endsWith('/strict') ? require('node:assert/strict') : require('node:assert')
    assert[key](...args)
  }
  if (!complete || child.status !== 0) return
  const token = require('node:crypto').randomUUID()
  const original = invoke(native, [...files, spec], token)
  if (original.error || original.status !== 0) return
  const evidence = original.output?.[3]?.toString()
  if (evidence === token + 'complete') process.stdout.write('complete')
  if (evidence === token + 'failed') process.stdout.write('failed')
}
try {
  judge()
} catch (error) {
  if (error instanceof require('node:assert').AssertionError) process.stdout.write('failed')
}
`

// Only the fresh judge gets the historical merge. Git consumes the bundle in
// isolation, after the credential used to fetch the two trusted trees is gone.
export async function judgeCase(
  env: Environment,
  c: EvalCase,
  delivery: Delivery,
  trial = false,
): Promise<CaseResult> {
  const original = c.original.mergedSha
  const checks = [...c.checks, ...(c.integrationChecks ?? [])]
  const reference = /^[a-f0-9]{40}$/.test(original) && !/^0+$/.test(original)
  if (!checks.length) return unmeasured(c, 'The case has no checks')
  if (!reference && !trial) return unmeasured(c, 'The case has no reference merge')
  return isolated(env, c.id, async (b, restrict) => {
    await command(b, checkout(c.repository, c.baseSha, dir))
    if (reference)
      await command(
        b,
        git + 'fetch --no-tags --depth=1 https://github.com/' + c.repository + '.git ' + original,
      )
    await restrict([{ domain: 'registry.npmjs.org' }, ...c.egress.map((domain) => ({ domain }))])
    const paths = async (range: string) =>
      (await command(b, git + 'diff --no-renames --name-only -z ' + range))
        .split('\0')
        .filter(Boolean)
    const tests = reference
      ? (await paths('--diff-filter=AM ' + c.baseSha + ' ' + original)).filter((p) =>
          TEST_FILE.test(p),
        )
      : []
    // Only credit a known runner. Resolve package scripts from the trusted base before
    // importing the bundle. A green wrapper or filtered run proves no coverage.
    const specs = tests.filter((path) => /^[\w./-]+\.(test|spec)\.[cm]?js$/.test(path))
    const explicit = new Set(checks.map((check) => check.command))
    let whole = false
    if (reference && specs.length && (explicit.has('npm test') || explicit.has('pnpm test'))) {
      const manifest = await command(b, git + 'show ' + c.baseSha + ':package.json')
      const scripts = manifest && JSON.parse(manifest)?.scripts
      whole = scripts?.test === 'node --test' && !scripts.pretest && !scripts.posttest
    }
    const covered =
      specs.length > 0 &&
      specs.length === tests.length &&
      (whole || specs.every((path) => explicit.has('node --test ' + path)))
    const missing = !reference
      ? 'The case has no reference merge'
      : !specs.length
        ? 'The original merge has no withheld tests'
        : 'The check does not establish that it runs the withheld tests'
    if (!covered && !trial) return unmeasured(c, missing)
    await b.uploadFile('/tmp/delivered.bundle', delivery.bundle)
    await command(
      b,
      git +
        'fetch --no-tags /tmp/delivered.bundle HEAD && ' +
        git +
        'merge-base --is-ancestor ' +
        c.baseSha +
        ' FETCH_HEAD',
    )
    const changed = await paths(c.baseSha + ' FETCH_HEAD')
    if (!changed.length || changed.some((p) => controls.test(p)))
      return unmeasured(c, 'Empty delivery or changed test infrastructure')
    if (covered) {
      // Restrict the candidate to implementation paths from the reference change.
      // Helpers, scripts, configuration, dependencies and unrelated files stay on the base.
      const referencePaths = new Set(await paths(c.baseSha + ' ' + original))
      const implementation = changed.filter((path) => !TEST_FILE.test(path))
      if (
        !implementation.length ||
        implementation.some(
          (path) =>
            !referencePaths.has(path) ||
            path.split('/').includes('node_modules') ||
            !/^(?:src\/(?:[\w-]+\/)*|)[\w-]+\.[cm]?js$/.test(path),
        )
      )
        return unmeasured(c, 'Unverified changes outside the reference implementation')
      await b.uploadFile('/tmp/implementation.json', JSON.stringify(implementation))
      const special = await paths('--diff-filter=DT ' + c.baseSha + ' FETCH_HEAD')
      if (
        special.length ||
        (await command(b, git + 'ls-tree -rz FETCH_HEAD'))
          .split('\0')
          .some((entry) => /^(120000|160000) /.test(entry))
      )
        return unmeasured(c, 'Unsupported file type in the delivery')
    }
    await command(
      b,
      git +
        'checkout -q --detach FETCH_HEAD && ' +
        git +
        'update-ref ' +
        shellEscapePosix('refs/remotes/origin/' + c.integrationBranch) +
        ' ' +
        c.baseSha,
    )
    // Candidate tests must not change discovery or replace the trusted suite.
    // Reset their paths before installing the historical test delta.
    const ownTests = changed.filter((p) => TEST_FILE.test(p))
    if (ownTests.length) {
      await b.uploadFile('/tmp/own-tests', ownTests.join('\0') + '\0')
      await command(
        b,
        git +
          `--literal-pathspecs restore --worktree --source=${c.baseSha} --pathspec-from-file=/tmp/own-tests --pathspec-file-nul`,
      )
    }
    if (tests.length) {
      await b.uploadFile('/tmp/withheld', tests.join('\0') + '\0')
      await command(
        b,
        git +
          '--literal-pathspecs restore --worktree --source=' +
          original +
          ' --pathspec-from-file=/tmp/withheld --pathspec-file-nul',
      )
    }
    await uploadChangesetCheck(b, checks)
    const measured = {
      id: c.id,
      durationMs: 0,
      costUsd: 0,
      attempts: 1,
      reviewRounds: 0,
      reachedVerdict: true,
    }
    if (covered) {
      // Read each spec directly from the original git object. Finish all proofs
      // before a normal check gets a chance to write to the working tree.
      await b.uploadFile('/tmp/reference.cjs', referenceRunner)
      for (const path of specs) {
        const evidence = await command(
          b,
          'cd ' +
            dir +
            ' && git show ' +
            original +
            ':' +
            shellEscapePosix(path) +
            ' | node /tmp/reference.cjs ' +
            shellEscapePosix(path),
          DEFAULT_CHECK_MS,
          32,
        )
        if (evidence === 'failed')
          return { ...measured, passed: false, reason: path + ' failed the delivered branch' }
        if (evidence !== 'complete') return unmeasured(c, 'Could not verify completion of ' + path)
      }
    }
    const explicitChecks = covered
      ? specs.map((path) => ({ name: path, command: 'node --test ./' + path }))
      : []
    for (const check of [...explicitChecks, ...checks]) {
      const result = await silent(b, 'cd ' + dir + ' && ' + check.command, DEFAULT_CHECK_MS)
      if (result.timedOut || result.exitCode === 124)
        return unmeasured(c, check.name + ' reached its time limit')
      if (result.exitCode !== 0)
        return { ...measured, passed: false, reason: check.name + ' failed the delivered branch' }
    }
    if (!covered) return unmeasured(c, missing + '. Trial checks passed without independent proof')
    return { ...measured, passed: true, reason: 'Passed checks with the original tests' }
  })
}
