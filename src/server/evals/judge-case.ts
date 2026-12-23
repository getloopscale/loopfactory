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
  // Start before even resolving the method. A getter or argument may throw
  // and be caught by the spec without ever calling the assertion.
  let offset = 0
  const parts = sites.map(({ start, end }, id) => {
    const part = source.slice(offset, start) + '__site(' + id + ')(' + source.slice(start, end) + ')'
    offset = end
    return part
  })
  const instrumented = parts.join('') + source.slice(offset)
  const parsed = ts.createSourceFile('spec.cjs', instrumented, ts.ScriptTarget.Latest, true)
  // Leave directives (notably 'use strict') first. Take the private recorder
  // off the main module before any delivery can obtain a reference to it.
  const start = parsed.statements.find(
    (statement) => !ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression),
  )?.getStart(parsed) ?? instrumented.length
  const native = instrumented.slice(0, start) +
    ';const __site = module.__site; delete module.__site;' + instrumented.slice(start)
  return { source: native, isolated: instrumented, count: sites.length }
}

// The restricted child runs trusted specs. Delivered CommonJS modules have their
// own intrinsics and no Node handles. Only primitives, the module's own objects
// (behind read-only views) and paired built-ins cross into or out of a module.
// The parent replays each assertion independently.
const referenceRunner = String.raw`
'use strict'
const { spawnSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const spec = resolve(process.argv[2])
const files = JSON.parse(readFileSync(__dirname + '/implementation.json', 'utf8')).map(p => resolve(p))
const { source, isolated, count } = JSON.parse(readFileSync(__dirname + '/spec.json', 'utf8'))
const tag = require('node:crypto').randomUUID()

// An exit listener can itself run more checks, including checks whose errors
// it catches. Publish only once the entire synchronous dispatch has returned.
function afterExit(finish) {
  const emit = process.emit, apply = Reflect.apply
  const { writeSync } = require('node:fs')
  let closed = false
  process.emit = function(event, code) {
    if (event !== 'exit' || this !== process) return apply(emit, this, arguments)
    let returned = false
    try {
      const result = apply(emit, this, arguments)
      returned = true
      return result
    } finally {
      closed = true
      finish(returned ? code : 1)
    }
  }
  // Even a wrapper around emit can invoke a check after dispatch. Any
  // trailing bytes invalidate the whole reply when the parent reads it.
  return () => { if (closed) writeSync(3, 'late') }
}
function observe(afterExit) {
  'use strict'
  const { readFileSync, writeSync } = require('node:fs')
  const { dirname, resolve } = require('node:path')
  const vm = require('node:vm')
  const util = require('node:util')
  const { create, hasOwn, is, setPrototypeOf } = Object
  const R = Reflect, finite = Number.isFinite, bind = Function.prototype.bind
  // Give the spec its own real intrinsics. Identity must hold even for keys in
  // Maps or Sets created before the implementation was loaded.
  const context = vm.createContext({process, Buffer, console, queueMicrotask,
    setImmediate, clearImmediate, setTimeout, clearTimeout, setInterval, clearInterval})
  // Capture the same built-ins in both realms before either program runs.
  // Each concrete typed array can shadow a method on the shared prototype.
  const roots = '[Function.prototype, Object.prototype, Array.prototype, String.prototype,' +
    'Number.prototype, Boolean.prototype, BigInt.prototype, Symbol.prototype, Map.prototype,' +
    'Set.prototype, WeakMap.prototype, WeakSet.prototype, Date.prototype, RegExp.prototype,' +
    'Promise.prototype, Error.prototype, ArrayBuffer.prototype, DataView.prototype,' +
    'Object.getPrototypeOf(Uint8Array.prototype), ...Object.getOwnPropertyNames(globalThis)' +
    '.filter(name => /[0-9]+(Clamped)?Array$/.test(name)).map(name => globalThis[name].prototype)]'
  const hostIntrinsics = vm.runInContext(roots, context)
  const FIELDS = ['value','get','set','writable','enumerable','configurable']
  const { source, spec, files, tag, live } = JSON.parse(readFileSync(0, 'utf8'))
  const run = vm.compileFunction(source, ['require', '__site'], {filename:spec, parsingContext:context})
  const modules = new Map(), checks = new Map(), pending = new Set(), timers = new Set()
  let invalid = false, returned = false, records = ''
  function unsupported() {
    invalid = true
    throw Error('unsupported reference check')
  }
  function scalar(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
        (finite(value) && !is(value, -0))) return value
    unsupported()
  }
  function own(item, key) {
    const descriptor = R.getOwnPropertyDescriptor(item, key)
    if (descriptor) setPrototypeOf(descriptor, null)
    return descriptor
  }
  const sameDescriptor = (a, b) => FIELDS.every(f => hasOwn(a, f) === hasOwn(b, f) && is(a[f], b[f]))
  const state = item => [R.getPrototypeOf(item), R.isExtensible(item), R.ownKeys(item).map(key => [key, own(item, key)])]
  const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2].length === b[2].length &&
    a[2].every(([key, d], i) => key === b[2][i][0] && sameDescriptor(d, b[2][i][1]))
  function notice() {
    for (const module of modules.values()) module.sync()
  }
  // Each delivered module gets its own intrinsics and no Node handles. An own
  // property can alias any inherited method, accessor or constructor, so the two
  // realms are paired before the implementation runs: each intrinsic once,
  // including symbols and cycles, without invoking any getters.
  function bridge(realm, intrinsics) {
    const views = new Map(), back = new Map(), wrappers = new WeakMap(), items = new WeakMap()
    function pair(item, local) {
      if (item === null || (typeof item !== 'object' && typeof item !== 'function')) return
      if (views.has(item) || back.has(local)) {
        if (views.get(item) !== local || back.get(local) !== item) unsupported()
        return
      }
      if (typeof local !== typeof item || local === null) unsupported()
      views.set(item, local)
      back.set(local, item)
      for (const key of R.ownKeys(item)) {
        const source = own(item, key), target = own(local, key)
        if (!target) unsupported()
        for (const field of ['value','get','set']) pair(source[field], target[field])
      }
    }
    pair(intrinsics[0], hostIntrinsics[0])
    pair(intrinsics[1], hostIntrinsics[1])
    // Pair the methods themselves, including symbol aliases and accessors.
    // Never copy the delivery's changes to collection prototypes into the spec.
    const owners = new Set()
    for (let i = 2; i < intrinsics.length; i++) {
      owners.add(intrinsics[i])
      for (const key of R.ownKeys(intrinsics[i])) {
        if (key === 'constructor') continue
        const source = own(intrinsics[i], key), target = own(hostIntrinsics[i], key)
        for (const field of ['value','get','set']) {
          if (typeof source[field] === 'function') pair(source[field], target[field])
        }
      }
    }
    const initial = new Map(Array.from(views.keys(), item => [item, state(item)]))
    const intact = item => same(initial.get(item), state(item))
    // Only scalars, the realm's own objects and their paired built-ins go in.
    function inward(value) {
      if (items.has(value)) return items.get(value)
      if (back.has(value)) return back.get(value)
      return scalar(value)
    }
    function outward(value) {
      return value !== null && (typeof value === 'object' || typeof value === 'function')
        ? view(value) : scalar(value)
    }
    // An accessor crosses only as a paired built-in, called on the view.
    function accessor(fn) {
      if (fn === undefined) return undefined
      if (!views.has(fn) || !intact(fn)) unsupported()
      return views.get(fn)
    }
    // The spec's methods keep their identities. Their prototype links follow
    // the delivered chain through stable read-only views, so saved references
    // see inherited changes without writing to the spec's global prototypes.
    const previous = new Map(initial)
    const method = item => typeof item === 'function' && item !== intrinsics[0]
    // An inherited method may acquire a new, possibly null-terminated,
    // chain. Only its data objects and functions get this exception to the normal
    // export shape. Never inspect a proxy supplied by the implementation.
    const links = new WeakSet()
    function prototypeView(proto) {
      for (let p = proto; p !== null && !views.has(p); p = R.getPrototypeOf(p)) {
        if (util.types.isProxy(p) || Array.isArray(p)) unsupported()
        links.add(p)
      }
      return view(proto)
    }
    function sync() {
      for (const [item, local] of views) {
        const current = state(item)
        // Until a prototype changes, preserve the spec's real prototype
        // identities (including instanceof). On the first change, stop before
        // returning it to the spec. Saved references need live views from
        // the start, so the parent must collect fresh evidence in that mode.
        if (!live && !method(item) && !same(initial.get(item), current)) {
          if (!invalid) writeSync(3, tag + 'prototype')
          unsupported()
        }
        if (method(item) && R.isExtensible(local)) {
          const proto = prototypeView(current[0])
          if (R.getPrototypeOf(local) !== proto && !R.setPrototypeOf(local, proto)) unsupported()
        }
        if (same(previous.get(item), current)) continue
        previous.set(item, current)
        if (!method(item)) continue
        // Preserve intrinsic links (such as Object.is and Function.prototype).
        // Names and lengths are configurable data, just like added properties.
        const original = new Set(initial.get(item)[2].map(([key]) => key))
        const fixed = key => original.has(key) && key !== 'name' && key !== 'length'
        // Keep the longest prefix already in order in each insertion-ordered
        // group. Recreating all configurable keys moves them past fixed ones.
        // Array indices sort numerically regardless of insertion order.
        const group = key => typeof key === 'symbol' ? 'symbol' :
          String(key >>> 0) === key && key !== '4294967295' ? 'index' : 'string'
        const remaining = { string: [], symbol: [], index: [] }
        for (const [key] of current[2]) remaining[group(key)].push(key)
        for (const key of R.ownKeys(local)) {
          const keys = remaining[group(key)]
          if (keys[0] === key) keys.shift()
          else if (fixed(key) || (group(key) === 'index' && hasOwn(item, key))) continue
          else if (!R.deleteProperty(local, key)) unsupported()
        }
        for (const [key, descriptor] of current[2]) {
          if (fixed(key)) continue
          if (!hasOwn(descriptor, 'value') ||
              !R.defineProperty(local, key, {...descriptor, value:view(descriptor.value)})) unsupported()
        }
        const keys = R.ownKeys(local)
        if (keys.length !== current[2].length || keys.some((key,i) => key !== current[2][i][0])) unsupported()
        if (!current[1]) R.preventExtensions(local)
      }
    }
    function view(item) {
      const callable = typeof item === 'function'
      if (!callable && (item === null || typeof item !== 'object')) return item
      const builtIn = views.has(item)
      if (builtIn && (!live || method(item))) return views.get(item)
      const expected = builtIn ? undefined : callable ? intrinsics[0] : intrinsics[1]
      if (!builtIn && (owners.has(item) || util.types.isProxy(item) ||
          (!links.has(item) && R.getPrototypeOf(item) !== expected))) unsupported()
      if (wrappers.has(item)) return wrappers.get(item)
      // A proxy for an unpaired intrinsic (for example an iterator's next)
      // would silently turn a true identity comparison into a regression.
      if (!builtIn && callable && /\{\s*\[native code\]\s*\}$/.test(
        R.apply(Function.prototype.toString, item, []))) unsupported()
      // A bound target has no own prototype. Only mirror one when it exists.
      const target = callable ? R.apply(bind, function() {}, [null]) : {}
      function refresh() {
        const proto = R.getPrototypeOf(item)
        if (!builtIn && !links.has(item) && proto !== expected) unsupported()
        const inherited = prototypeView(proto)
        if (R.getPrototypeOf(target) !== inherited && !R.setPrototypeOf(target, inherited)) unsupported()
        const keys = R.ownKeys(item)
        for (const key of R.ownKeys(target)) {
          if (!hasOwn(item, key) && !R.deleteProperty(target, key)) unsupported()
        }
        for (const key of keys) {
          const descriptor = own(item, key)
          if (hasOwn(descriptor, 'value')) descriptor.value = view(descriptor.value)
          else if (!builtIn) unsupported()
          else {
            descriptor.get = accessor(descriptor.get)
            descriptor.set = accessor(descriptor.set)
          }
          if (!R.defineProperty(target, key, descriptor)) unsupported()
        }
        if (!R.isExtensible(item)) R.preventExtensions(target)
        // The delivered realm's own order, symbols included.
        return keys
      }
      // Inherited reads follow the delivered chain, not the spec's built-ins.
      function lookup(key) {
        for (let o = item; o !== null; o = R.getPrototypeOf(o)) {
          const descriptor = own(o, key)
          if (!descriptor) continue
          if (hasOwn(descriptor, 'value')) return view(descriptor.value)
          const get = accessor(descriptor.get)
          return get && R.apply(get, proxy, [])
        }
        return undefined
      }
      const proxy = new Proxy(target, setPrototypeOf({
        apply(_, receiver, args) {
          let result
          try {
            result = R.apply(item, receiver === undefined ? undefined : inward(receiver), args.map(inward))
          } catch { unsupported() }
          notice()
          return result === undefined ? undefined : outward(result)
        },
        get(target, key) { refresh(); return lookup(key) },
        has(target, key) {
          refresh()
          for (let o = item; o !== null; o = R.getPrototypeOf(o)) if (hasOwn(o, key)) return true
          return false
        },
        ownKeys: refresh,
        getOwnPropertyDescriptor(target, key) { refresh(); return R.getOwnPropertyDescriptor(target, key) },
        getPrototypeOf(target) { refresh(); return R.getPrototypeOf(target) },
        isExtensible(target) { refresh(); return R.isExtensible(target) },
        construct: unsupported, setPrototypeOf: unsupported, preventExtensions: unsupported,
        set: unsupported, defineProperty: unsupported, deleteProperty: unsupported
      }, null))
      wrappers.set(item, proxy)
      items.set(proxy, item)
      return proxy
    }
    return { realm, view, sync }
  }
  function load(name) {
    if (typeof name !== 'string') unsupported()
    if (['assert','node:assert','node:assert/strict','assert/strict'].includes(name)) {
      const assertions = create(null)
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
      const realm = vm.createContext(create(null), {codeGeneration:{strings:false, wasm:false}})
      vm.runInContext("const module = {exports:{}}, exports = module.exports; " +
        "const require = name => { if (/^(node:)?assert(\\/strict)?$/.test(name)) return {}; throw Error() }", realm)
      const intrinsics = vm.runInContext(roots, realm)
      const module = bridge(realm, intrinsics)
      vm.compileFunction(readFileSync(file, 'utf8'), [], {filename:file, parsingContext:realm})()
      modules.set(file, module)
    }
    const module = modules.get(file)
    const value = vm.runInContext('module.exports', module.realm)
    notice()
    if (typeof value !== 'function') return scalar(value)
    return module.view(value)
  }
  load.main = { filename: spec }
  let outstanding = 0
  function site(id) {
    checking()
    outstanding++
    return check => assertion(id, check)
  }
  function assertion(id, check) {
    if (!checks.has(check)) unsupported()
    const [name, key] = checks.get(check)
    return (...args) => {
      notice()
      const n = key === 'ok' ? 1 : 2
      if (args.length < n) unsupported()
      // Strict reference comparisons reduce to a boolean without transferring
      // objects or invoking a delivery's conversion hooks in the parent.
      const references = (key === 'strictEqual' || key === 'notStrictEqual') &&
        args.slice(0,n).some(v => typeof v === 'function' || (v !== null && typeof v === 'object'))
      const operands = references ? [is(args[0], args[1]), true] : args.slice(0,n).map(scalar)
      records += (records ? ',' : '') + JSON.stringify([id,name,key,...operands])
      if (records.length > 60000) unsupported()
      check(...operands)
      outstanding--
    }
  }
  // A pending promise alone does not keep Node alive. Require natural event-loop
  // drainage as well as settlement, including work scheduled after the spec returns.
  const hook = require('node:async_hooks').createHook({
    init(id, type) {
      if (type === 'PROMISE') pending.add(id)
      if (type === 'Timeout' || type === 'Immediate') timers.add(id)
    },
    // One microtask can change a saved method and the next can restore it
    // before the spec asserts the value it read between them.
    before: notice,
    destroy(id) { timers.delete(id) },
    promiseResolve(id) { pending.delete(id) }
  })
  let drained = false
  process.on('beforeExit', () => { drained = true })
  const checking = afterExit(code => {
    hook.disable()
    try { notice() } catch { invalid = true }
    if (!invalid && modules.size && records) {
      const complete = returned && drained && !code && !outstanding && !pending.size && !timers.size
      writeSync(3, tag + (complete ? 'complete' : 'threw') + '[' + records + ']')
    }
  })
  hook.enable()
  const result = run(load, site)
  if (result === undefined) returned = true
  else if (util.types.isPromise(result)) result.then(() => { returned = true })
  else unsupported()
}
// The isolated observer cannot predict Node globals. Require the same sequence
// of successful assertion sites in the real CommonJS main module as well.
// This is a veto only. No native output can substitute for isolated evidence.
function native(afterExit) {
  const { readFileSync, writeSync } = require('node:fs')
  const { token, source, sequence } = JSON.parse(readFileSync(0, 'utf8'))
  const spec = process.argv[1]
  const Module = require('node:module')
  const { AssertionError } = require('node:assert')
  const apply = Reflect.apply, isInstance = Function.prototype[Symbol.hasInstance]
  // Capture the exact original method at every site. Another assert method
  // substituted by a delivery (for example ok for strictEqual) is not evidence.
  const expected = sequence.map(([id,name,key]) => ({id, check:require(name)[key]}))
  // Rebinding a global function (e.g. Number) or the assertion itself
  // cannot overturn a failure observed with the original bindings.
  const globals = globalThis, descriptor = Object.getOwnPropertyDescriptor
  const bindings = Object.entries(Object.getOwnPropertyDescriptors(globals))
    .filter(([, d]) => typeof d.value === 'function')
  let substituted = false
  let loaded = false, drained = false, failed = false, invalid = false, seen = 0
  let outstanding = 0
  function site(id) {
    checking()
    outstanding++
    return check => assertion(id, check)
  }
  function assertion(id, check) {
    return (...args) => {
      const next = expected[seen]
      if (!next || next.id !== id) invalid = true
      else if (next.check !== check) substituted = true
      for (let i = 0; i < bindings.length; i++) {
        const binding = bindings[i]
        if (descriptor(globals, binding[0])?.value !== binding[1].value) substituted = true
      }
      try {
        apply(check, undefined, args)
        outstanding--
        seen++
      } catch (error) {
        if (apply(isInstance, AssertionError, [error])) failed = true
        else invalid = true
        throw error
      }
    }
  }
  const pending = new Set()
  const timers = new Set()
  const add = pending.add.bind(pending), remove = pending.delete.bind(pending)
  const start = timers.add.bind(timers), end = timers.delete.bind(timers)
  const size = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get
  const hook = require('node:async_hooks').createHook({
    init(id, type) {
      if (type === 'PROMISE') add(id)
      if (type === 'Timeout' || type === 'Immediate') start(id)
    },
    destroy: end,
    promiseResolve: remove
  })
  process.on('beforeExit', () => { drained = true })
  const checking = afterExit(code => {
    if (failed) writeSync(3, token + 'failed')
    else if (!invalid && loaded && drained && !code && !outstanding &&
             !apply(size, pending, []) && !apply(size, timers, []))
      writeSync(3, token + (substituted ? 'substituted' : seen === expected.length ? 'complete' : 'short'))
  })
  // Restore the loader before any delivery is imported. Only the historical
  // spec is instrumented. The delivery gets Node's normal loader and globals.
  const compile = Module.prototype._compile
  Module.prototype._compile = function(text, file, ...rest) {
    if (file !== spec) return apply(compile, this, [text, file, ...rest])
    Module.prototype._compile = compile
    this.__site = site
    hook.enable()
    const result = apply(compile, this, [source, file, ...rest])
    loaded = true
    return result
  }
  try {
    Module.runMain(spec)
  } catch (error) {
    if (!failed) throw error
  }
}
function invoke(fn, paths, input) {
  return spawnSync(process.execPath, [
    '--permission', ...paths.map(p => '--allow-fs-read=' + p), '-e', '(' + fn + ')(' + afterExit + ')', spec
  ], {env:{}, input, stdio:['pipe','ignore','ignore','pipe'],
      timeout:60000, killSignal:'SIGKILL', maxBuffer:65536})
}
function nativeRun(records) {
  const sequence = records.map(([id,name,key]) => [id,name,key])
  const token = require('node:crypto').randomUUID()
  const original = invoke(native, [...files, spec], JSON.stringify({token, source, sequence}))
  if (original.error?.code === 'ETIMEDOUT') return 'timeout'
  if (original.error || original.signal) return
  const evidence = original.output?.[3]?.toString()
  if (original.status === 0 && evidence === token + 'complete') return 'complete'
  if (original.status === 0 && evidence === token + 'short') return 'short'
  if (original.status === 0 && evidence === token + 'substituted') return 'substituted'
  if (evidence === token + 'failed') return 'failed'
}
function judge(live = false) {
  const child = invoke(observe, files, JSON.stringify({spec, source:isolated, files, tag, live}))
  const reply = child.output?.[3]?.toString()
  if (child.error?.code === 'ETIMEDOUT') return 'timeout'
  if (child.error || child.signal || !reply || !count) return
  if (!live && reply === tag + 'prototype') return judge(true)
  const status = /^(complete|threw)\[/.exec(reply.slice(tag.length))
  if (!reply.startsWith(tag) || !status) return
  const complete = status[1] === 'complete'
  const records = JSON.parse(reply.slice(tag.length + status[0].length - 1))
  const seen = new Set()
  for (const [index, [id,name,key,...args]] of records.entries()) {
    if (!Number.isInteger(id) || id < 0 || id >= count ||
        !['assert','node:assert','node:assert/strict','assert/strict'].includes(name) ||
        !['strictEqual','deepStrictEqual','equal','deepEqual','ok','notStrictEqual'].includes(key) ||
        args.length !== (key === 'ok' ? 1 : 2) ||
        args.some(v => v !== null && typeof v === 'object')) return
    try {
      require(name)[key](...args)
    } catch (error) {
      if (!(error instanceof require('node:assert').AssertionError)) return
      // A changed built-in can make an identity check disagree across realms.
      // A native pass cannot resolve that disagreement. A clean native run
      // ending before the isolated failure (e.g. a disabled forEach) skipped
      // that assertion entirely, so the isolated failure still stands.
      const evidence = nativeRun(records.slice(0, index + 1))
      if (evidence === 'short' || evidence === 'substituted') return 'failed'
      return evidence === 'failed' || evidence === 'timeout' ? evidence : undefined
    }
    seen.add(id)
  }
  if (!complete || child.status !== 0 || seen.size !== count) return
  return nativeRun(records)
}
// Anything else, such as an unreadable reply, proves nothing and exits quietly.
let verdict
try {
  verdict = judge()
} catch {}
if (verdict) process.stdout.write(verdict)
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
