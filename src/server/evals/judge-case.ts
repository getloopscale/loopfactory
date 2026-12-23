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

// Only the historical spec runs in this process. Its synchronous CommonJS imports
// of delivered code run in a read-only child, with no access to the test or the
// controller's output. The child supplies data for assertions, never a verdict.
// Unsupported imports, missing values and tests without assertions are unmeasured.
const referenceRunner = String.raw`
'use strict'
const { execFileSync, spawn } = require('node:child_process')
const { readFileSync, openSync, closeSync, unlinkSync, writeSync } = require('node:fs')
const { resolve, dirname } = require('node:path')
const assert = require('node:assert/strict')
const spec = process.argv[2]
const files = JSON.parse(readFileSync(__dirname + '/implementation.json', 'utf8')).map(p => resolve(p))

// Blocking pipes keep require() and calls synchronous. Close unused ends so
// an exit during any call yields EOF, even when the exit status is zero.
const tag = require('node:crypto').randomUUID()
function pipe(name) {
  const path = __dirname + '/' + tag + name
  execFileSync('mkfifo', [path])
  const bootstrap = openSync(path, 'r+')
  const ends = [openSync(path, 'r'), openSync(path, 'w')]
  closeSync(bootstrap)
  unlinkSync(path)
  return ends
}
function line(fd) {
  const buf = Buffer.alloc(65536)
  const { readSync } = require('node:fs')
  let n = 0
  while (n < buf.length) {
    const size = readSync(fd, buf, n, buf.length - n)
    if (!size) break
    n += size
    if (buf[n-1] === 10) return buf.toString('utf8', 0, n-1)
  }
  throw Error('missing or oversized reply')
}
function serve() {
  const { writeSync } = require('node:fs')
  const encode = JSON.stringify, decode = JSON.parse, finite = Number.isFinite, is = Object.is
  // Let Node own its module cache. Calls refer to the exact function returned
  // by require, even if a later require observes a replacement export.
  const functions = []
  const indexOf = functions.indexOf.bind(functions)
  let tag
  for (;;) {
    const request = decode(line(0))
    if (!tag) tag = request.tag
    const { file, args } = request
    if (file === undefined) {
      writeSync(3, tag + 'done\n')
      return
    }
    const fn = args && functions[file]
    const value = args ? fn(...args) : require(file)
    if (!args && typeof value === 'function') {
      let id = indexOf(value)
      if (id < 0) {
        id = functions.length
        functions[id] = value
      }
      writeSync(3, tag + 'function:' + id + '\n')
    } else if (value === null || typeof value === 'string' || typeof value === 'boolean' || (finite(value) && !is(value,-0)))
      writeSync(3, tag + encode(value) + '\n')
    else throw Error('unsupported value')
  }
}
const [input, send] = pipe('in'), [receive, output] = pipe('out')
const child = spawn('timeout', ['--kill-after=2', '60', process.execPath,
  '--permission', ...files.map(p => '--allow-fs-read=' + p), '-e', line + '\n(' + serve + ')()'
], {env:{}, stdio:[input,'ignore','ignore',output]})
closeSync(input)
closeSync(output)
let reads = 0, assertions = 0, incomplete = false, first = true
function request(file, args) {
  try {
    // Only the wrapper receives the tag, before loading any delivered code.
    const message = JSON.stringify({tag:first ? tag : undefined, file, args}) + '\n'
    if (Buffer.byteLength(message) > 65536) throw Error('oversized request')
    first = false
    writeSync(send, message)
    const reply = line(receive)
    if (!reply.startsWith(tag)) throw Error('invalid reply')
    return reply.slice(tag.length)
  } catch (error) {
    incomplete = true
    throw error
  }
}
const functions = new Map()
function read(file, args) {
  if (args?.some(v => v !== null && typeof v !== 'string' && typeof v !== 'boolean' && (!Number.isFinite(v) || Object.is(v,-0)))) {
    incomplete = true
    throw Error('unsupported argument')
  }
  const data = request(file, args)
  if (!args && /^function:\d+$/.test(data)) {
    const id = Number(data.slice(9))
    if (!functions.has(id)) functions.set(id, function (...values) {
      if (this !== undefined) {
        incomplete = true
        throw Error('unsupported receiver')
      }
      return read(id, values)
    })
    return functions.get(id)
  }
  const value = JSON.parse(data)
  if (value !== null && typeof value === 'object') throw Error('unsupported value')
  reads++
  return value
}
const checks = Object.create(null)
for (const key of ['strictEqual','deepStrictEqual','equal','deepEqual','ok','notStrictEqual']) {
  checks[key] = (...args) => {
    assert[key](...args)
    assertions++
  }
}
function load(name) {
  if (['assert','node:assert','node:assert/strict','assert/strict'].includes(name)) return checks
  const file = resolve(dirname(spec),name)
  if (!name.startsWith('.') || !files.includes(file)) throw Error('unsupported import')
  return read(file,null)
}
let verdict = ''
try {
  const result = require('node:vm').runInNewContext(readFileSync(0,'utf8'), {require:load}, {timeout:60000})
  if (!incomplete && reads && assertions && !result?.then) verdict = 'complete'
} catch (error) {
  if (!incomplete && error instanceof assert.AssertionError) verdict = 'failed'
} finally {
  try {
    if (verdict && request() !== 'done') verdict = ''
  } catch { verdict = '' }
  closeSync(send)
  closeSync(receive)
}
child.on('close', code => {
  if (code === 0 && !incomplete) process.stdout.write(verdict)
})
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
