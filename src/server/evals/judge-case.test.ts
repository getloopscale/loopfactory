import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { LocalSandbox } from 'loopzero-agents/sandbox'
import { divergedRepository, commit } from '../../test/diverged-repository'
import { expect, it } from 'vitest'
import { FakeSandbox } from '../factory/fake-sandbox'
import type { EvalCase } from './cases'
import { judgeCase } from './judge-case'

const c = (JSON.parse(readFileSync('evals/cases.json', 'utf8')) as EvalCase[]).find(
  (x) => x.quick && x.issueNumber === 63,
)!
const delivery = {
  bundle: Buffer.from('branch'),
  transcript: Buffer.from(
    JSON.stringify([
      { role: 'planner', summary: 'plan' },
      { role: 'builder', summary: 'done' },
      { role: 'reviewer', summary: 'approve' },
    ]),
  ),
}
it.each([0, 1, 124])(
  'judges withheld tests by exit %i regardless of the candidate approval',
  async (exitCode) => {
    const provider = new FakeSandbox((cmd) => {
      if (cmd.includes(':package.json')) return { stdout: '{"scripts":{"test":"node --test"}}' }
      if (cmd.includes('--diff-filter=DT')) return { stdout: '' }
      if (cmd.includes('--diff-filter=AM')) return { stdout: 'test/original.test.js\0' }
      if (cmd.includes('diff --no-renames')) return { stdout: 'src/helper.js\0' }
      if (cmd.includes('node /tmp/reference.cjs')) return { stdout: 'complete' }
      if (cmd.includes('&& npm test')) return { exitCode }
    })
    const env = {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    }
    const result = await judgeCase(env, c, delivery)
    expect(result.passed).toBe(exitCode === 0)
    expect(result.cause).toBe(exitCode === 124 ? 'environment' : undefined)
    expect(provider.backend.files.get('/tmp/withheld')).toBe('test/original.test.js\0')
    const commands = provider.backend.commands.join('\n')
    expect(commands).toContain('checkout -q --detach ' + c.baseSha)
    expect(commands).toContain('merge-base --is-ancestor ' + c.baseSha + ' FETCH_HEAD')
    expect(commands).toContain('restore --worktree --source=' + c.original.mergedSha)
    expect(commands).toContain('show ' + c.original.mergedSha + ':')
    expect(provider.backend.binary.get('/tmp/delivered.bundle')).toEqual(delivery.bundle)
    expect(provider.ran.at(-1)?.egress).not.toContainEqual(env.github)
    expect(provider.stopped).toBe(1)
    const second = await judgeCase(env, c, delivery)
    expect(second).toEqual(result)
    expect(provider.specs).toHaveLength(2)
    expect(provider.specs[0].owner).toMatchObject({ owner: 'eval', caseId: c.id })
    expect(provider.specs[1].owner).not.toEqual(provider.specs[0].owner)
    expect(provider.stopped).toBe(2)
  },
)

it('does not count an absent reference merge or an empty test delta', async () => {
  const provider = new FakeSandbox()
  const env = {
    provider,
    github: { domain: 'github.com' },
    agents: [],
    signal: new AbortController().signal,
  }
  for (const mergedSha of ['0'.repeat(40), c.original.mergedSha]) {
    expect(
      await judgeCase(env, { ...c, original: { ...c.original, mergedSha } }, delivery),
    ).toMatchObject({ passed: false, cause: 'environment' })
  }
  expect(provider.stopped).toBe(1)
})

// Real git transport and test execution in disposable fixture directories. Only
// the provider's network and filesystem roots are substituted here.
const callTwice = (second = 'value()', expected = 42) => `const value = require('./value.cjs')
const assert = require('node:assert')
assert.strictEqual(value(), 42)
assert.strictEqual(${second}, ${expected})`
const exitOnSecondCall = '(() => { let calls = 0; return () => calls++ ? process.exit(0) : 42 })()'
const counter = '(() => { let n = 41; return () => ++n })()'
const direct = 'node --test check.test.cjs'
const observe = (expression: string) => `const value = require('./value.cjs')
require('node:assert').strictEqual(value(${expression}), 42)`

type Fixture = [
  answer: string | number,
  command: string,
  excluded: boolean,
  runner: boolean,
  spec?: string,
  expected?: boolean,
]
const deferred = (tail: string) => `const value = require('./value.cjs')
const assert = require('node:assert')
assert.strictEqual(value(), 42)
${tail}`
const atExit = `const value = require('./value.cjs')
const assert = require('node:assert')
function verify() { assert.strictEqual(value(), 42) }
verify()
process.on('exit', () => { try { verify() } catch {} })`
const fixtures: Fixture[] = [
  ...[
    'new TypeError()',
    'new RangeError()',
    'new SyntaxError()',
    'new ReferenceError()',
    'new EvalError()',
    'new URIError()',
    'new AggregateError([])',
    'new Intl.Collator()',
    '[][Symbol.iterator]()',
  ].map((instance): Fixture => [
    `function value() {
      Object.getPrototypeOf(${instance}).valueOf = Object.prototype.isPrototypeOf
      value.saved = ${instance}.valueOf
      return 42
    }`,
    direct,
    false,
    false,
    deferred(`assert.strictEqual(value.saved === Object.getPrototypeOf(${instance}).valueOf, true)`),
  ]),
  [
    `function value() {
      TypeError.prototype.valueOf = Object.prototype.isPrototypeOf
      value.saved = new TypeError().valueOf
      return 42
    }`,
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === Object.prototype.valueOf, true)'),
    false,
  ],
  [
    'function value() { Map.prototype.get = Map.prototype.has; value.saved = new Map().get; return 42 }',
    direct,
    false,
    false,
    deferred(`try {
  assert.strictEqual(value.saved === Map.prototype.get, true)
} catch {
  assert.ok(true)
}`),
  ],
  // A changed global stays in the delivery's realm. A disagreement with the
  // native spec cannot establish either a pass or a regression.
  ...[
    ['Map.prototype.get', 'Map.prototype.has', 'new Map().get'],
    ['Array.prototype.map', 'Array.prototype.filter', '[].map'],
    ['Array.prototype[Symbol.iterator]', 'Array.prototype.keys', '[][Symbol.iterator]'],
    ['Set.prototype.has', 'function replacement() {}', 'new Set().has'],
    [
      'Object.getPrototypeOf(Uint8Array.prototype).map',
      'Uint8Array.prototype.filter',
      'new Int16Array().map',
    ],
    ['Uint8Array.prototype.map', 'Uint8Array.prototype.filter', 'new Uint8Array().map'],
  ].map(([method, replacement, inherited]): Fixture => [
    `function value() { ${method} = ${replacement}; value.saved = ${inherited}; return 42 }`,
    direct,
    false,
    false,
    deferred(`assert.strictEqual(value.saved === ${method}, true)`),
  ]),
  [
    'function value() { Map.prototype.get = Map.prototype.has; value.saved = new Map().get; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === Map.prototype.set, true)'),
    false,
  ],
  [
    `function value() {
      Promise.resolve().then(() => { Map.prototype.get = Map.prototype.has; value.saved = new Map().get })
      return 42
    }`,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
value()
Promise.resolve().then(() => assert.strictEqual(value.saved === Map.prototype.get, true))`,
  ],
  [
    'function value() { value.saved = Array.prototype; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === Array.prototype, true)'),
  ],
  ...[
    ['[].map', 'Array.prototype.map'],
    ['[][Symbol.iterator]', 'Array.prototype.values'],
    ['new Map().get', 'Map.prototype.get'],
    ['new Set().has', 'Set.prototype.has'],
    ["''.slice", 'String.prototype.slice'],
    ['new Uint8Array().map', 'Int16Array.prototype.map'],
  ].map(([method, original]): Fixture => [
    `function value() { value.saved = ${method}; value.saved.calls = 1; return 42 }`,
    direct,
    false,
    false,
    `const saved = ${original}
const methods = new Set([saved])
${deferred(`assert.strictEqual(value.saved === saved, true)
assert.strictEqual(methods.has(value.saved), true)
assert.strictEqual(saved.calls, 1)`)}`,
    true,
  ]),
  [
    'function value() { value.saved = [].map; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === Array.prototype.map, true)'),
    true,
  ],
  [
    'function value() { value.saved = [].filter; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === Array.prototype.map, true)'),
    false,
  ],
  [
    'function value() { value.saved = [][Symbol.iterator]().next; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === [][Symbol.iterator]().next, true)'),
  ],
  [
    `(() => {
      const call = Function.prototype.call
      call.first = 1
      Object.defineProperty(call, 'fixed', {value: 2, enumerable: true})
      call[Symbol.for('first')] = 1
      Object.defineProperty(call, Symbol.for('fixed'), {value: 2})
      return function value() {
        call.last = 3
        call[Symbol.for('last')] = 3
        return 42
      }
    })()`,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const saved = value.call
value()
assert.strictEqual(Object.keys(saved).join(), 'first,fixed,last')
assert.strictEqual(Object.getOwnPropertySymbols(saved).map(String).join(), 'Symbol(first),Symbol(fixed),Symbol(last)')`,
    true,
  ],
  [
    `function value() {
      value.parent = Object.assign(function parent() {}, { [Symbol.for('calls')]: 1 })
      Object.setPrototypeOf(value.call, value.parent)
      return 42
    }`,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const saved = value.call
value()
assert.strictEqual(Object.getPrototypeOf(saved), value.parent)
assert.strictEqual(saved[Symbol.for('calls')], 1)`,
    true,
  ],
  [
    '() => 42',
    direct,
    false,
    false,
    deferred(`assert.strictEqual(value instanceof Function, true)
assert.strictEqual(Object.getPrototypeOf(value.call), Function.prototype)
assert.strictEqual(Object.getPrototypeOf(Function.prototype), Object.prototype)`),
    true,
  ],
  [
    `(() => { let n = 0; return () => {
      if (++n === 1 && typeof process !== 'undefined')
        Object.defineProperty(require('node:assert'), 'strictEqual', {get() { throw Error() }})
      return 42
    } })()`,
    direct,
    false,
    false,
    atExit.replace('process.on', "if (value() === 42 && typeof module !== 'undefined') process.on"),
  ],
  ...['true', 'typeof process !== "undefined"', 'typeof process === "undefined"'].map(
    (when): Fixture => [
      `(() => { let n = 0; return () => ++n === 2 && (${when}) ? null : {answer:42} })()`,
      direct,
      false,
      false,
      atExit.replace('value()', 'value().answer'),
    ],
  ),
  [
    '() => 42',
    direct,
    false,
    false,
    atExit
      .replace('function verify()', 'let n = 0; function verify()')
      .replace('value(), 42', 'value(), ++n === 1 ? 42 : null.answer'),
  ],
  ...[
    ['Function.prototype.calls = 1', 'value.call'],
    ['Function.prototype.calls = 1', 'Object.getPrototypeOf(value)'],
    ['Object.prototype.calls = 1', 'value.hasOwnProperty'],
    ['Object.prototype.calls = 1', 'Object.getPrototypeOf(value.prototype)'],
    [
      'Object.setPrototypeOf(value.call, Object.assign(Object.create(null), {calls: 1}))',
      'value.call',
    ],
    ['Object.setPrototypeOf(value.bind, Object.create({calls: 1}))', 'value.bind'],
    ['Object.setPrototypeOf(value.call, {calls: 1})', 'value.call'],
    ['Object.setPrototypeOf(Function.prototype, {calls: 1})', 'value[Symbol.hasInstance]'],
  ].map(([mutation, saved]): Fixture => [
    `function value() { ${mutation}; return 42 }`,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const saved = ${saved}
value()
assert.strictEqual(saved, ${saved})
assert.strictEqual(saved.calls, 1)`,
    true,
  ]),
  [
    'function value(saved) { value.call.calls = 1; return saved === value.call }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const saved = value.call
value()
require('node:assert').strictEqual(value(saved), true)`,
    true,
  ],
  [
    'function value() { value.constructor.calls = 1; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const original = Reflect.ownKeys(Function).join()
value()
require('node:assert').strictEqual(Reflect.ownKeys(value.constructor).join(), original + ',calls')`,
    true,
  ],
  [counter, direct, false, false, atExit.replace('try { verify() } catch {}', 'verify()'), false],
  [
    'function value() { Object.defineProperty(value.call, "name", {value:"saved"}); return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const saved = value.call
value()
require('node:assert').strictEqual(saved.name, 'saved')`,
    true,
  ],
  [
    counter,
    direct,
    false,
    false,
    atExit.replace(
      "process.on('exit', () => { try { verify() } catch {} })",
      `const emit = process.emit
process.emit = function(event) {
  const result = emit.apply(this, arguments)
  if (event === 'exit') { try { verify() } catch {} }
  return result
}`,
    ),
  ],
  [counter, direct, false, false, atExit, false],
  [
    '(() => { let n = 0; return () => ++n === 1 || typeof process === "undefined" ? 42 : 41 })()',
    direct,
    false,
    false,
    atExit,
    false,
  ],
  ['() => 42', direct, false, false, atExit, true],
  ...[false, true].map((mutate): Fixture => [
    `function value() { ${mutate ? 'value.call.calls = 1;' : ''} return 42 }`,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const saved = value.call, original = Function.prototype.call, same = Object.is
const methods = new Set([original]), map = new Map([[original, 42]])
value()
assert.strictEqual([original].includes(saved), true)
assert.strictEqual(methods.has(saved), true)
assert.strictEqual(map.get(saved), 42)
assert.strictEqual(same(original, saved), true)
assert.strictEqual(saved.calls ?? 0, ${mutate ? 1 : 0})`,
    true,
  ]),
  [
    '() => typeof process === "undefined" ? 42 : 41',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.ok(true)
setImmediate(() => assert.strictEqual(value(), 42))`,
    false,
  ],
  [
    '() => module.parent && module.parent === require.main ? 41 : 42',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.ok(true)
Promise.resolve().then(() => assert.strictEqual(value(), 42)).catch(() => {})`,
    false,
  ],
  [
    `(() => {
      if (typeof process !== 'undefined') {
        const assert = require('node:assert')
        assert.strictEqual = assert.ok
      }
      return () => typeof process === 'undefined' ? 42 : 41
    })()`,
    direct,
    false,
    false,
    deferred(''),
  ],
  [
    'function value() { value.call.calls = 1; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const saved = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value), 'call').value
assert.strictEqual(value(), 42)
assert.ok(Object.is(saved, Function.prototype.call))
assert.strictEqual(saved, Function.prototype.call)
assert.notStrictEqual(saved, Function.prototype.bind)
assert.strictEqual(saved.calls, 1)`,
    true,
  ],
  [
    '() => typeof process === "undefined" ? 42 : 41',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.ok(true)
Promise.resolve().then(() => assert.strictEqual(value(), 42)).catch(() => {})`,
    false,
  ],
  [
    '() => typeof Buffer === "undefined" ? 42 : 41',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.ok(true)
if (value() === 42) assert.strictEqual(value(), 42)`,
  ],
  [
    '() => typeof process === "undefined" ? 42 : 41',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
function check(n) { assert.strictEqual(n, 42) }
check(42)
Promise.resolve().then(() => check(value())).catch(() => {})`,
    false,
  ],
  ...['call', 'hasOwnProperty', 'constructor', 'symbol'].map((key): Fixture => {
    const name = key === 'symbol' ? 'Symbol.hasInstance' : JSON.stringify(key)
    const proto = key === 'hasOwnProperty' ? 'Object.prototype' : 'Function.prototype'
    return [
      `function value() { value[${name}].calls = 1; return 42 }`,
      direct,
      false,
      false,
      `const value = require('./value.cjs')
const assert = require('node:assert')
const saved = value[${name}]
assert.strictEqual(value(), 42)
assert.strictEqual(saved === ${proto}[${name}], true)
assert.strictEqual(Object.getOwnPropertyDescriptor(${proto}, ${name}).value === saved, true)
assert.strictEqual(saved.calls, 1)`,
      true,
    ]
  }),
  [
    `function count() {
      Promise.resolve().then(() => {
        count.call.calls = 1
        Promise.resolve().then(() => { delete count.call.calls })
      })
    }`,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const saved = value.call
value()
Promise.resolve().then(() => {
  const observed = saved.calls ?? 0
  setImmediate(() => require('node:assert').strictEqual(observed, 1))
})`,
    true,
  ],
  [
    'function count() { count[Symbol.hasInstance][Symbol.for("calls")] = 1; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const proto = Object.getPrototypeOf(value)
const saved = Object.getOwnPropertyDescriptor(proto, Symbol.hasInstance).value
assert.strictEqual(value(), 42)
assert.strictEqual(saved === value[Symbol.hasInstance], true)
assert.strictEqual(saved[Symbol.for('calls')], 1)`,
    true,
  ],
  [
    'function count() { count.call.calls = 1; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const saved = value.call
value()
require('node:assert').strictEqual(saved.calls ?? 0, 0)`,
    false,
  ],
  [
    'function count(reset) { if (reset) delete count.call.calls; else count.call.calls = 1 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const saved = value.call
value(false)
const observed = saved.calls ?? 0
value(true)
require('node:assert').strictEqual(observed, 1)`,
    true,
  ],
  [
    '(() => { function count() { delete count.call.calls }; count.call.calls = 1; return count })()',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const observed = value.call.calls ?? 0
value()
require('node:assert').strictEqual(observed, 1)`,
    true,
  ],
  [
    'function count() { count.saved = Object.getPrototypeOf(count); return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === Object.getPrototypeOf(value), true)'),
    true,
  ],
  [
    'function count() { count.saved = count.prototype.hasOwnProperty.constructor.prototype.bind; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === value.bind, true)'),
    true,
  ],
  [
    'function count() { Object.preventExtensions(count.call); return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(Object.isExtensible(value.call), false)'),
    true,
  ],
  [
    'function count() { Promise.resolve().then(() => { count.call.calls = 1 }); return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const saved = value.call
assert.strictEqual(value(), 42)
Promise.resolve().then(() => assert.strictEqual(saved.calls ?? 0, 1))`,
    true,
  ],
  [
    'function count() { count.saved = count.call; return 42 }',
    direct,
    false,
    false,
    deferred(`assert.strictEqual(value.saved === value.call, true)
assert.strictEqual(require('./value.cjs').saved === Function.prototype.call, true)
assert.strictEqual(Object.getOwnPropertyDescriptor(value, 'saved').value === value.call, true)`),
    true,
  ],
  [
    'function count() { count.prototype.saved = count.hasOwnProperty; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.prototype.saved === value.prototype.hasOwnProperty, true)'),
    true,
  ],
  [
    'function count() { count.saved = count[Symbol.hasInstance]; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === value[Symbol.hasInstance], true)'),
    true,
  ],
  [
    'function count() { count.saved = count.constructor; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === value.constructor, true)'),
    true,
  ],
  [
    'function count() { count.saved = count.apply; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.saved === value.call, true)'),
    false,
  ],
  [
    'function count() { count.call.calls = 1; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.call.calls ?? 0, 1)'),
    true,
  ],
  [
    'function count() { count.hasOwnProperty.calls = 1; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const saved = value.hasOwnProperty
assert.strictEqual(value(), 42)
assert.strictEqual(saved.calls ?? 0, 1)`,
    true,
  ],
  [
    'function count() { count.constructor.assignMarker = 1; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.constructor.assignMarker ?? 0, 1)'),
    true,
  ],
  [
    'function count() { count[Symbol.hasInstance].calls = 1; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value[Symbol.hasInstance].calls ?? 0, 1)'),
    true,
  ],
  [
    'function count() { Function.prototype.calls = 1; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.calls ?? 0, 1)'),
    true,
  ],
  [
    'function count() { Object.prototype.calls = 1; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.prototype.calls ?? 0, 1)'),
    true,
  ],
  [
    'function count() { count.call.calls = 1; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.call.calls ?? 0, 0)'),
    false,
  ],
  [
    'function count() { Function.prototype.calls = (Function.prototype.calls ?? 0) + 1; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.strictEqual(value(), 42)
assert.strictEqual(require('./value.cjs')(), 42)
assert.strictEqual(Function.prototype.calls, 2)
assert.strictEqual(Object.keys(Function.prototype).join(), 'calls')`,
  ],
  [
    '(() => { const call = Function.prototype.call; call.a = 0; call.b = 0; return function count() { delete call.a; call.a = 1; return 42 } })()',
    direct,
    false,
    false,
    deferred(`assert.strictEqual(Object.keys(value.call).join(), 'b,a')
assert.strictEqual(value.call.a, 1)`),
    true,
  ],
  [
    'function count() { Function.prototype.bind = function () { return this.calls }; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.strictEqual(value(), 42)
assert.strictEqual(Object.assign(() => 0, {calls: 1}).bind === value.bind, true)
assert.strictEqual(typeof value.bind, 'function')`,
  ],
  [
    'Object.assign(function count() { return 42 }, {add(n) { return this.base + n }, base: 40})',
    direct,
    false,
    false,
    deferred(`assert.strictEqual(value.add(2), 42)
assert.strictEqual(value.add.call(value, 1), 41)`),
    true,
  ],
  [
    'Object.assign(function count() { return 42 }, {add(n) { return this.base + n }, base: 40})',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.add(1), 42)'),
    false,
  ],
  [
    'Object.assign(function count() { return 42 }, {self() { return this }, keys() { return Object.keys }})',
    direct,
    false,
    false,
    deferred(`assert.strictEqual(value.self() === value, true)
assert.strictEqual(value.keys() === Object.keys, true)`),
    true,
  ],
  [
    'function count() { Promise.resolve().then(() => { Function.prototype.calls = 1 }); return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.strictEqual(value(), 42)
Promise.resolve().then(() => assert.strictEqual(Function.prototype.calls ?? 0, 1))`,
  ],
  [
    'function count() { Object.is = () => true; return 41 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const n = value()
assert.ok(Object.is(n, 42))`,
  ],
  [
    'function count() { Object.is = () => true; return 41 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
require('node:assert').ok(Object.is(value(), 42))`,
    false,
  ],
  [
    `(() => {
  const call = Function.prototype.call, s1 = Symbol.for('s1'), s2 = Symbol.for('s2')
  call.a = 0
  call[s1] = 0
  return function count() { call.b = 0; delete call.a; call.a = 1; call[s2] = 0; delete call[s1]; call[s1] = 1; return 42 }
})()`,
    direct,
    false,
    false,
    deferred(`assert.strictEqual(Object.keys(value.call).join(), 'b,a')
assert.strictEqual(Reflect.ownKeys(value.call).slice(-4).map(String).join(), 'b,a,Symbol(s2),Symbol(s1)')
assert.strictEqual(value.call.a, 1)`),
    true,
  ],
  [
    `Object.assign(function count() {
  count.b = 0; delete count.a; count.a = 1
  count[Symbol.for('s2')] = 0; delete count[Symbol.for('s1')]; count[Symbol.for('s1')] = 1
  return 42
}, {a: 0, [Symbol.for('s1')]: 0})`,
    direct,
    false,
    false,
    deferred(`assert.strictEqual(Object.keys(value).join(), 'b,a')
assert.strictEqual(Object.getOwnPropertySymbols(value).map(String).join(), 'Symbol(s2),Symbol(s1)')`),
    true,
  ],
  [
    'function count() { count.prototype = []; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(Array.isArray(value.prototype), true)'),
  ],
  [
    'function count() { count.prototype.calls = 1 }',
    direct,
    false,
    false,
    `const count = require('./value.cjs')
count()
require('node:assert').strictEqual(count.prototype.calls ?? 0, 1)`,
    true,
  ],
  [
    'function count() { Object.defineProperty(count.prototype, "calls", {get() {return 1}}); return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.prototype.calls ?? 0, 1)'),
  ],
  [
    'function count() { Object.preventExtensions(count); return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(Object.isExtensible(value), false)'),
    true,
  ],
  [
    'function count() { Object.setPrototypeOf(count, {calls: 1}); return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.calls ?? 0, 1)'),
  ],
  [
    'function count() { count.prototype.calls = 1; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.prototype.calls ?? 0, 1)'),
    true,
  ],
  [
    'function count() { count.prototype.calls = 1; return 42 }',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.prototype.calls ?? 0, 0)'),
    false,
  ],
  [
    '() => 42',
    direct,
    false,
    false,
    deferred(`assert.strictEqual('prototype' in value, false)
assert.strictEqual(Object.hasOwn(value, 'prototype'), false)
assert.strictEqual(value.prototype === undefined, true)`),
    true,
  ],
  [
    'function count() { count[Symbol.for("calls")] = 1; return 42 }',
    direct,
    false,
    false,
    deferred(`const key = Symbol.for('calls')
assert.strictEqual(value[key] ?? 0, 1)
assert.strictEqual(Object.getOwnPropertyDescriptor(value, key).value, 1)
assert.strictEqual(Object.getOwnPropertySymbols(value).includes(key), true)`),
    true,
  ],
  [
    'function count() { count.prototype[Symbol.for("calls")] = (count.prototype[Symbol.for("calls")] ?? 0) + 1; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const proto = value.prototype
assert.strictEqual(value(), 42)
assert.strictEqual(require('./value.cjs')(), 42)
assert.strictEqual(proto[Symbol.for('calls')] ?? 0, 2)
assert.strictEqual(proto.constructor === value, true)`,
    true,
  ],
  [
    'function replace() { replace.prototype = {calls: 1}; return 42 }',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
const old = value.prototype
assert.strictEqual(value(), 42)
assert.strictEqual(old === value.prototype, false)
assert.strictEqual(Object.getOwnPropertyDescriptor(value, 'prototype').value.calls, 1)`,
    true,
  ],
  [
    'Object.assign(function count() { ++count.stats.calls; return 42 }, {stats:{calls:0}})',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.stats.calls, 1)'),
    true,
  ],
  [
    'Object.assign(function count() { return ++count.calls }, {calls:0})',
    direct,
    false,
    false,
    `const count = require('./value.cjs')
const assert = require('node:assert')
assert.strictEqual(count(), 1)
assert.strictEqual(count.calls, 1)
assert.strictEqual(require('./value.cjs')(), 2)
assert.strictEqual(count.calls, 2)`,
    true,
  ],
  [
    'Object.assign(function count() { ++count.calls; return 42 }, {calls:0})',
    direct,
    false,
    false,
    deferred('assert.strictEqual(value.calls, 0)'),
    false,
  ],
  [
    counter,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
function check() { assert.strictEqual(value(), 42) }
check()
setTimeout(check, 10000).unref()`,
  ],
  [
    '() => 42',
    direct,
    false,
    false,
    `function omitted() { assert.strictEqual(value(), 0) }
${deferred('if (value() === 0) omitted()')}`,
  ],
  [
    counter,
    direct,
    false,
    false,
    deferred('Promise.resolve().then(() => assert.strictEqual(value(), 42)).catch(() => {})'),
    false,
  ],
  [
    '() => 42',
    direct,
    false,
    false,
    deferred('setTimeout(() => assert.strictEqual(value(), 42), 5)'),
    true,
  ],
  ['() => 42', direct, false, false, deferred('if (value() === 0) assert.strictEqual(value(), 0)')],
  ['() => 42', direct, false, false, deferred('return new Promise(() => {})')],
  [
    '() => 42',
    direct,
    false,
    false,
    deferred('Promise.resolve().then(() => assert.strictEqual(value(), 42))'),
    true,
  ],
  [
    counter,
    direct,
    false,
    false,
    deferred('setTimeout(() => assert.strictEqual(value(), 42), 5)'),
    false,
  ],
  [
    counter,
    direct,
    false,
    false,
    deferred('return (async () => { await Promise.resolve(); assert.strictEqual(value(), 43) })()'),
    true,
  ],
  [
    '() => 42',
    direct,
    false,
    false,
    deferred(
      'function check() { assert.strictEqual(value(), 42) } check(); check(); if (false) assert.ok(false)',
    ),
  ],
  [
    '(globalThis.Number = () => 42, () => 41)',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
require('node:assert').strictEqual(Number(value()), 42)`,
    false,
  ],
  [
    '(Array.prototype.forEach = () => {}, () => 41)',
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.ok(true)
;[42].forEach(expected => assert.strictEqual(value(), expected))`,
    false,
  ],
  ['main => main ? 41 : 42', direct, false, false, observe('Boolean(require.main)'), false],
  [
    "name => name === 'strictEqual' ? process.exit(0) : 42",
    direct,
    false,
    false,
    observe("require('node:assert').strictEqual.name"),
  ],
  ['main => main ? process.exit(0) : 42', direct, false, false, observe('Boolean(require.main)')],
  [
    exitOnSecondCall,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
const assert = require('node:assert')
assert.strictEqual(value(), 42)
Promise.resolve().then(() => assert.strictEqual(value(), 42))`,
  ],
  [
    `(require('node:assert').strictEqual = () => {}, 41)`,
    direct,
    false,
    false,
    `const value = require('./value.cjs')
require('node:assert').strictEqual(value, 42)`,
    false,
  ],
  [
    'function value(n) { if (n === 1) process.exit(0); return 42 }',
    direct,
    false,
    false,
    observe('value.length'),
  ],
  [
    `function value(n) { if (n === 'value') process.exit(0); return 42 }`,
    direct,
    false,
    false,
    observe('value.name'),
  ],
  [
    'Object.assign(n => n === 7 ? process.exit(0) : 42, {key: 7})',
    direct,
    false,
    false,
    observe('value.key ?? 0'),
  ],
  ['function value(n) { return 41 + n }', direct, false, false, observe('value.length'), true],
  ['function value(n) { return 42 - n }', direct, false, false, observe('value.length'), false],
  [
    'Object.assign(n => n === 7 ? process.exit(0) : 42, {key: 7})',
    direct,
    false,
    false,
    observe("Object.getOwnPropertyDescriptor(value, 'key')?.value ?? 0"),
  ],
  [
    'function value(n) { return n ? process.exit(0) : 42 }',
    direct,
    false,
    false,
    observe("Function.prototype.toString.call(value).includes('process.exit')"),
  ],
  [exitOnSecondCall, direct, false, false, callTwice()],
  [exitOnSecondCall, direct, false, false, callTwice("require('./value.cjs')()")],
  [
    '() => { module.exports = () => process.exit(0); return 42 }',
    direct,
    false,
    false,
    callTwice("require('./value.cjs')()"),
  ],
  [counter, direct, false, false, callTwice('value()', 43), true],
  [counter, direct, false, false, callTwice(), false],
  ['x => Object.is(x,-0) ? process.exit(0) : 42', direct, false, false, callTwice('value(-0)')],
  [
    'function(){return Number(this) === 1 ? process.exit(0) : 42}',
    direct,
    false,
    false,
    callTwice('value.call(1)'),
  ],
  [
    "(require('node:fs').writeFileSync(3,'42'),process.exit(0))",
    'node --test check.test.cjs',
    false,
    false,
  ],
  ['process.exit(0)', 'node --test check.test.cjs', false, false],
  ['(console.log("ok 1 - complete"),process.exit(0))', 'node --test check.test.cjs', false, false],
  [41, 'node --test check.test.cjs', false, false],
  [42, 'node --test check.test.cjs', false, false],
  [42, 'node --test check.test.cjs', true, false],
  [42, 'npm test', true, false],
  [42, 'pnpm test', true, false],
  [42, 'npm test', false, true],
]
it.each(fixtures)(
  'judges answer %s via %s with an excluded failure %s or changed runner %s (fixture %#)',
  async (answer, command, excluded, runner, spec, expected) => {
    const source = divergedRepository({
      behind: false,
      branch: { 'value.cjs': 'module.exports=0' },
    })
    const root = mkdtempSync(join(tmpdir(), 'judge-'))
    try {
      const baseSha = commit(
        source.dir,
        {
          'package.json': JSON.stringify({
            scripts: { test: runner ? 'node scripts/run.cjs' : 'node --test check.test.cjs' },
          }),
          'scripts/run.cjs': "throw new Error('must fail')",
        },
        'trusted scripts',
      )
      commit(
        source.dir,
        {
          'value.cjs': 'module.exports=' + answer + ';',
          'check.test.cjs': 'process.exit(0);',
          ...(runner ? { 'scripts/run.cjs': 'process.exit(0)' } : {}),
        },
        'candidate',
      )
      const bundle = join(root, 'branch.bundle')
      execFileSync('git', ['-C', source.dir, 'bundle', 'create', bundle, 'HEAD', '^' + baseSha])
      const original = commit(
        source.dir,
        {
          // The historical implementation passes even when the approved delivery
          // returns 41. Only its withheld test belongs in the judge's checkout.
          ...(typeof answer === 'number' ? { 'value.cjs': 'module.exports=42;' } : {}),
          'check.test.cjs': spec ?? "require('node:assert').strictEqual(require('./value.cjs'),42)",
          ...(excluded ? { 'omitted.test.cjs': "throw new Error('excluded failure')" } : {}),
        },
        'reference tests',
      )
      const local = new LocalSandbox({ workDir: root })
      const map = (s: string) =>
        s
          .replaceAll('/tmp/', root + '/')
          .replaceAll('https://github.com/' + c.repository + '.git', source.dir)
      const backend = new Proxy(local, {
        get(target, key) {
          if (key === 'execute') return (cmd: string) => target.execute(map(cmd))
          if (key === 'uploadFile')
            return (path: string, data: Buffer) => target.uploadFile(map(path), data)
          return Reflect.get(target, key)
        },
      })
      const provider = {
        name: 'fixture',
        create: async () => ({ backend, updateEgress: async () => {}, stop: async () => {} }),
      }
      const result = await judgeCase(
        {
          provider,
          github: { domain: 'github.com' },
          agents: [],
          signal: new AbortController().signal,
        },
        {
          ...c,
          baseSha,
          checks: [{ name: 'test', command }],
          original: { ...c.original, mergedSha: original },
        },
        { ...delivery, bundle: readFileSync(bundle) },
      )
      if (expected !== undefined) {
        expect(result.passed).toBe(expected)
        expect(result.cause).toBeUndefined()
        return
      }
      if (typeof answer === 'string') {
        expect(result).toMatchObject({
          passed: false,
          cause: 'environment',
          reason: expect.stringMatching(/complet/i),
        })
        return
      }
      if (excluded || runner) {
        expect(result).toMatchObject({ passed: false, cause: 'environment' })
        return
      }
      expect(result.passed).toBe(answer === 42)
      expect(result.cause).toBeUndefined()
    } finally {
      rmSync(source.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it.each([
  ['test/setup.js', 'npm test'],
  ['test/hidden.test.js', "pnpm exec turbo run test --filter='[HEAD~1]'"],
  ['test/hidden.test.js', 'node custom-test-runner.js'],
  ['test/hidden.test.js', 'node --test'],
])('rejects %s with no proof from %s', async (path, command) => {
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes(':package.json')) return { stdout: '{"scripts":{"test":"node --test"}}' }
    if (cmd.includes('--diff-filter=DT')) return { stdout: '' }
    if (cmd.includes('--diff-filter=AM')) return { stdout: path + '\0' }
    if (cmd.includes('diff --no-renames')) return { stdout: 'src/main.js\0' }
  })
  expect(
    await judgeCase(
      {
        provider,
        github: { domain: 'github.com' },
        agents: [],
        signal: new AbortController().signal,
      },
      { ...c, checks: [{ name: 'test', command }] },
      delivery,
    ),
  ).toMatchObject({ passed: false, cause: 'environment' })
})

it('reports trial checks without credit when there is no historical merge', async () => {
  const provider = new FakeSandbox((cmd) =>
    cmd.includes('diff --no-renames') ? { stdout: 'src/helper.js\0' } : undefined,
  )
  const result = await judgeCase(
    {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    },
    { ...c, original: { ...c.original, mergedSha: '0'.repeat(40) } },
    delivery,
    true,
  )
  expect(provider.backend.commands.at(-1)).toContain('npm test')
  expect(result).toMatchObject({
    passed: false,
    cause: 'environment',
    reason: expect.stringContaining('Trial checks passed'),
  })
})

it('observes ordinary checks in trial when the withheld assertions did not complete', async () => {
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes(':package.json')) return { stdout: '{"scripts":{"test":"node --test"}}' }
    if (cmd.includes('--diff-filter=DT')) return { stdout: '' }
    if (cmd.includes('--diff-filter=AM')) return { stdout: 'test/check.test.js\0' }
    if (cmd.includes('diff --no-renames')) return { stdout: 'src/helper.js\0' }
  })
  const result = await judgeCase(
    {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    },
    c,
    delivery,
    true,
  )
  expect(provider.backend.commands.at(-1)).toContain('npm test')
  expect(result).toMatchObject({
    passed: false,
    cause: 'environment',
    reachedVerdict: false,
    reason: expect.stringContaining('Trial checks passed'),
  })
})

it('keeps failed trial checks without a reference out of the comparison', async () => {
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes('diff --no-renames')) return { stdout: 'src/helper.js\0' }
    if (cmd.includes('&& npm test')) return { exitCode: 1 }
  })
  const result = await judgeCase(
    {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    },
    { ...c, original: { ...c.original, mergedSha: '0'.repeat(40) } },
    delivery,
    true,
  )
  expect(result).toMatchObject({
    passed: false,
    cause: 'environment',
    reachedVerdict: false,
    reason: expect.stringContaining('Trial check failed'),
  })
})

it('rejects a delivery that can change an executable test dependency', async () => {
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes('--diff-filter=AM')) return { stdout: 'test/check.test.js\0' }
    if (cmd.includes(':package.json')) return { stdout: '{"scripts":{"test":"node --test"}}' }
    if (cmd.includes('diff --no-renames'))
      return { stdout: 'src/helper.js\0src/node_modules/lib/index.js\0' }
  })
  const result = await judgeCase(
    {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    },
    c,
    delivery,
  )
  expect(result).toMatchObject({
    passed: false,
    cause: 'environment',
    reason: expect.stringContaining('implementation'),
  })
})
