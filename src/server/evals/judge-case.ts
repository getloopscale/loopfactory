import { shellEscapePosix } from 'loopzero-agents/sandbox'
import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { uploadChangesetCheck } from '../factory/changeset-check'
import { TEST_FILE } from '../factory/test-weakening'
import type { EvalCase } from './cases'
import type { CaseResult } from './compare'
import {
  EvaluationTimeout,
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

// Number the assertion sites in the historical source before loading any delivery.
// Only direct calls on a literal assert import (or its const binding) are supported.
// Counting calls alone would let a repeated first assertion stand in for a skipped one.
async function assertions(source: string) {
  const ts = await import('typescript')
  const file = ts.createSourceFile(
    'spec.cjs',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  )
  const bindings = new Set<string>()
  const imports = new Set<import('typescript').Node>()
  const declarations = new Set<import('typescript').Node>()
  const sites: { start: number; end: number }[] = []
  let supported = true

  // A helper may refer to a binding declared later in the file.
  function collect(node: import('typescript').Node) {
    if (ts.isIdentifier(node) && node.text === 'require') {
      const call = node.parent
      if (
        ts.isPropertyAccessExpression(call) &&
        call.expression === node &&
        call.name.text === 'main'
      )
        return
      if (
        !ts.isCallExpression(call) ||
        call.expression !== node ||
        call.arguments.length !== 1 ||
        !ts.isStringLiteral(call.arguments[0])
      ) {
        supported = false
      } else if (/^(node:)?assert(\/strict)?$/.test(call.arguments[0].text)) {
        const parent = call.parent
        if (
          ts.isVariableDeclaration(parent) &&
          ts.isIdentifier(parent.name) &&
          ts.isVariableDeclarationList(parent.parent) &&
          parent.parent.flags & ts.NodeFlags.Const
        ) {
          bindings.add(parent.name.text)
          declarations.add(parent.name)
        } else imports.add(call)
      }
    }
    // A bridge cannot reproduce the source text of a delivered function.
    if (ts.isIdentifier(node) && ['toString', '__site'].includes(node.text)) supported = false
    ts.forEachChild(node, collect)
  }
  function visit(node: import('typescript').Node) {
    if (
      imports.has(node) ||
      (ts.isIdentifier(node) && bindings.has(node.text) && !declarations.has(node))
    ) {
      const parent = node.parent
      if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent
      ) {
        sites.push({ start: parent.getStart(file), end: parent.end })
      } else supported = false
    }
    ts.forEachChild(node, visit)
  }
  collect(file)
  visit(file)
  if (!supported) return { source: '', count: 0 }
  let offset = 0
  const parts = sites.map(({ start, end }, id) => {
    const part = source.slice(offset, start) + '__site(' + id + ',' + source.slice(start, end) + ')'
    offset = end
    return part
  })
  return { source: parts.join('') + source.slice(offset), count: sites.length }
}

// The restricted child runs trusted specs. Delivered CommonJS modules have their
// own intrinsics and no Node handles. Only primitive arguments and results cross
// into or out of a module. The parent replays each assertion independently.
const referenceRunner = String.raw`
'use strict'
const { spawnSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const spec = resolve(process.argv[2])
const files = JSON.parse(readFileSync(__dirname + '/implementation.json', 'utf8')).map(p => resolve(p))
const { source, count } = JSON.parse(readFileSync(__dirname + '/spec.json', 'utf8'))
const tag = require('node:crypto').randomUUID()

function observe() {
  'use strict'
  const { readFileSync, writeSync } = require('node:fs')
  const { dirname, resolve } = require('node:path')
  const vm = require('node:vm')
  const { source, spec, files, tag } = JSON.parse(readFileSync(0, 'utf8'))
  const run = vm.compileFunction(source, ['require', '__site'], {filename:spec})
  const modules = new Map(), checks = new Map(), pending = new Set(), timers = new Set()
  let invalid = false, returned = false, records = ''
  function unsupported() {
    invalid = true
    throw Error('unsupported reference check')
  }
  function scalar(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
        (Number.isFinite(value) && !Object.is(value, -0))) return value
    unsupported()
  }
  // An own property can alias any inherited method, accessor or constructor.
  // Pair the two realms before the implementation runs. Walk each intrinsic
  // once, including symbols and cycles, without invoking any getters.
  function inheritedViews(intrinsics) {
    const views = new Map()
    function pair(item, local) {
      if (item === null || (typeof item !== 'object' && typeof item !== 'function')) return
      if (views.has(item)) {
        if (views.get(item) !== local) unsupported()
        return
      }
      if (typeof local !== typeof item || local === null) unsupported()
      views.set(item, local)
      for (const key of Reflect.ownKeys(item)) {
        const source = Object.getOwnPropertyDescriptor(item, key)
        const target = Object.getOwnPropertyDescriptor(local, key)
        if (!target) unsupported()
        for (const field of ['value','get','set']) pair(source[field], target[field])
      }
    }
    pair(intrinsics[0], Function.prototype)
    pair(intrinsics[1], Object.prototype)
    const snapshot = () => Array.from(views.keys(), item => [
      Object.getPrototypeOf(item), Object.isExtensible(item), Object.getOwnPropertyDescriptors(item)
    ])
    const before = snapshot()
    return { views, unchanged: () => require('node:util').isDeepStrictEqual(before, snapshot()) }
  }
  function load(name) {
    if (typeof name !== 'string') unsupported()
    if (['assert','node:assert','node:assert/strict','assert/strict'].includes(name)) {
      const assertions = Object.create(null)
      for (const key of ['strictEqual','deepStrictEqual','equal','deepEqual','ok','notStrictEqual']) {
        const check = require(name)[key]
        assertions[key] = check
        checks.set(check, [name, key])
      }
      return Object.freeze(assertions)
    }
    const file = resolve(dirname(spec), name)
    if (name[0] !== '.' || !files.includes(file)) unsupported()
    if (!modules.has(file)) {
      const realm = vm.createContext(Object.create(null), {codeGeneration:{strings:false, wasm:false}})
      vm.runInContext("const module = {exports:{}}, exports = module.exports; " +
        "const require = name => { if (/^(node:)?assert(\\/strict)?$/.test(name)) return {}; throw Error() }", realm)
      const intrinsics = [...vm.runInContext('[Function.prototype, Object.prototype]', realm)]
      const inherited = inheritedViews(intrinsics)
      vm.compileFunction(readFileSync(file, 'utf8'), [], {filename:file, parsingContext:realm})()
      modules.set(file, { realm, intrinsics, ...inherited, wrappers: new WeakMap() })
    }
    const { realm, intrinsics, views, wrappers, unchanged } = modules.get(file)
    const value = vm.runInContext('module.exports', realm)
    if (!unchanged()) unsupported()
    if (typeof value !== 'function') return scalar(value)

    // Keep identity across imports and saved references, including the cycle
    // through fn.prototype.constructor. Never expose a delivered object directly.
    function view(item) {
      const callable = typeof item === 'function'
      if (!callable && (item === null || typeof item !== 'object')) return item
      if (views.has(item)) return views.get(item)
      const expected = callable ? intrinsics[0] : intrinsics[1]
      if (require('node:util').types.isProxy(item) || Object.getPrototypeOf(item) !== expected) unsupported()
      if (wrappers.has(item)) return wrappers.get(item)
      // A bound target has no own prototype. Only mirror one when it exists.
      const target = callable ? (function() {}).bind(null) : {}
      function refresh() {
        if (Object.getPrototypeOf(item) !== expected) unsupported()
        const keys = Reflect.ownKeys(item)
        for (const key of Reflect.ownKeys(target)) {
          if (!Object.hasOwn(item, key)) delete target[key]
        }
        for (const key of keys) {
          const descriptor = Object.getOwnPropertyDescriptor(item, key)
          if (!Object.hasOwn(descriptor, 'value')) unsupported()
          descriptor.value = view(descriptor.value)
          Object.defineProperty(target, key, descriptor)
        }
        if (!Object.isExtensible(item)) Object.preventExtensions(target)
        return keys
      }
      const proxy = new Proxy(target, {
        apply(_, receiver, args) {
          // A later call may restore an intrinsic after the spec read it.
          if (!unchanged()) unsupported()
          try {
            const result = Reflect.apply(item, receiver === undefined ? undefined : scalar(receiver), args.map(scalar))
            if (!unchanged()) unsupported()
            return result === undefined ? undefined : scalar(result)
          } catch { unsupported() }
        },
        get(target, key) { refresh(); return Reflect.get(target, key) },
        has(target, key) { refresh(); return Reflect.has(target, key) },
        ownKeys: refresh,
        getOwnPropertyDescriptor(target, key) { refresh(); return Reflect.getOwnPropertyDescriptor(target, key) },
        getPrototypeOf(target) { refresh(); return Reflect.getPrototypeOf(target) },
        isExtensible(target) { refresh(); return Reflect.isExtensible(target) },
        construct: unsupported, setPrototypeOf: unsupported, preventExtensions: unsupported,
        set: unsupported, defineProperty: unsupported, deleteProperty: unsupported
      })
      wrappers.set(item, proxy)
      return proxy
    }
    return view(value)
  }
  load.main = { filename: spec }
  function site(id, check) {
    if (!checks.has(check)) unsupported()
    const [name, key] = checks.get(check)
    return (...args) => {
      // A saved method may have changed without another read through the
      // export proxy. Never replay operands from incompatible realms.
      for (const module of modules.values()) if (!module.unchanged()) unsupported()
      const n = key === 'ok' ? 1 : 2
      if (args.length < n) unsupported()
      const operands = args.slice(0,n).map(scalar)
      records += (records ? ',' : '') + JSON.stringify([id,name,key,...operands])
      if (records.length > 60000) unsupported()
      check(...operands)
    }
  }
  // A pending promise alone does not keep Node alive. Require natural event-loop
  // drainage as well as settlement, including work scheduled after the spec returns.
  const hook = require('node:async_hooks').createHook({
    init(id, type) {
      if (type === 'PROMISE') pending.add(id)
      if (type === 'Timeout' || type === 'Immediate') timers.add(id)
    },
    destroy(id) { timers.delete(id) },
    promiseResolve(id) { pending.delete(id) }
  })
  let drained = false
  process.on('beforeExit', () => { drained = true })
  process.on('exit', code => {
    hook.disable()
    if (!invalid && modules.size && records && [...modules.values()].every(m => m.unchanged())) {
      const complete = returned && drained && !code && !pending.size && !timers.size
      writeSync(3, tag + (complete ? 'complete' : 'threw') + '[' + records + ']')
    }
  })
  hook.enable()
  const result = run(load, site)
  if (result === undefined) returned = true
  else if (require('node:util').types.isPromise(result)) result.then(() => { returned = true })
  else unsupported()
}
// Also veto a run that does not finish under the original Node entry point.
// This process shares no state with the independent assertion recorder.
function native() {
  const { readFileSync, writeSync } = require('node:fs')
  const token = readFileSync(0, 'utf8')
  const spec = process.argv[1]
  const { AssertionError } = require('node:assert')
  try {
    require('node:module').runMain(spec)
    if (require.cache[spec]?.loaded) process.once('beforeExit', () => writeSync(3, token + 'complete'))
  } catch (error) {
    if (error instanceof AssertionError) writeSync(3, token + 'failed')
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
  if (child.error?.code === 'ETIMEDOUT') return process.stdout.write('timeout')
  if (child.error || child.signal || !reply || !count) return
  const complete = reply.startsWith(tag + 'complete[')
  if (!complete && !reply.startsWith(tag + 'threw[')) return
  const records = JSON.parse(reply.slice(tag.length + (complete ? 8 : 5)))
  const seen = new Set()
  for (const [id,name,key,...args] of records) {
    if (!Number.isInteger(id) || id < 0 || id >= count ||
        !['assert','node:assert','node:assert/strict','assert/strict'].includes(name) ||
        !['strictEqual','deepStrictEqual','equal','deepEqual','ok','notStrictEqual'].includes(key) ||
        args.length !== (key === 'ok' ? 1 : 2) ||
        args.some(v => v !== null && typeof v === 'object')) return
    require(name)[key](...args)
    seen.add(id)
  }
  if (!complete || child.status !== 0 || seen.size !== count) return
  const token = require('node:crypto').randomUUID()
  const original = invoke(native, [...files, spec], token)
  if (original.error?.code === 'ETIMEDOUT') return process.stdout.write('timeout')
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
    try {
      await command(
        b,
        git +
          'fetch --no-tags /tmp/delivered.bundle HEAD && ' +
          git +
          'merge-base --is-ancestor ' +
          c.baseSha +
          ' FETCH_HEAD',
      )
    } catch (error) {
      if (error instanceof EvaluationTimeout) throw error
      return unmeasured(c, 'Invalid delivery bundle or case base')
    }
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
    let unverified = covered ? undefined : missing
    if (covered) {
      // Read each spec directly from the original git object. Finish all proofs
      // before a normal check gets a chance to write to the working tree.
      await b.uploadFile('/tmp/reference.cjs', referenceRunner)
      for (const path of specs) {
        const source = await command(b, git + 'show ' + original + ':' + shellEscapePosix(path))
        await b.uploadFile('/tmp/spec.json', JSON.stringify(await assertions(source)))
        const evidence = await command(
          b,
          'cd ' + dir + ' && node /tmp/reference.cjs ' + shellEscapePosix(path),
          DEFAULT_CHECK_MS,
          32,
        )
        if (evidence === 'timeout') return unmeasured(c, path + ' timed out')
        if (evidence === 'failed')
          return { ...measured, passed: false, reason: path + ' failed the delivered branch' }
        if (evidence !== 'complete') {
          unverified = 'Could not verify completion of ' + path
          if (!trial) return unmeasured(c, unverified)
          break
        }
      }
    }
    const explicitChecks = covered
      ? specs.map((path) => ({ name: path, command: 'node --test ./' + path }))
      : []
    for (const check of [...explicitChecks, ...checks]) {
      const result = await silent(b, 'cd ' + dir + ' && ' + check.command, DEFAULT_CHECK_MS)
      if (result.timedOut || result.exitCode === 124)
        return unmeasured(c, check.name + ' reached its time limit')
      if (unverified && result.exitCode !== 0)
        return unmeasured(c, unverified + '. Trial check failed: ' + check.name)
      if (result.exitCode !== 0)
        return { ...measured, passed: false, reason: check.name + ' failed the delivered branch' }
    }
    if (unverified)
      return unmeasured(c, unverified + '. Trial checks passed without independent proof')
    return { ...measured, passed: true, reason: 'Passed checks with the original tests' }
  })
}
