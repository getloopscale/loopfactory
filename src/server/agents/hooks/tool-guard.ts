/**
 * The trust layer's inline guard on an agent's tool calls in the sandbox (#1957): a Claude Code plugin whose
 * `PreToolUse` and `PostToolUse` hooks send the tool's input before it runs (`direction: "tool_input"`) and its output
 * before the agent reads it (`direction: "tool_output"`) to the guard. The hook calls the guard with no key: the
 * sandbox's firewall attaches it (`trustEgress` in `trust/contract.ts`), so nothing in the sandbox can read it.
 *
 * - A block (422 `POLICY_BLOCKED` with the policy and the reason, as `trust/guard.ts` reads it, or a 200 `block`)
 *   refuses the call with the guard's reason and the policy, which the agent reads; on an output it withholds the
 *   output. A reason that quotes what was judged is dropped. Any other 422 fails closed, as an outage.
 * - `modify` replaces the output the agent sees, in the tool's own shape: Claude Code drops a replacement whose shape
 *   is not the tool's and uses the original, so a replacement that cannot keep the shape withholds every text
 *   instead. A `modify` of an input refuses the call: the guard changed what the agent asked to run.
 * - A guard that cannot be reached, or answers in another shape, refuses the call (fail closed), and the reason
 *   names the trust layer.
 * - Code is full of bare runs of 10 to 16 digits (journal timestamps, ids, durations), which the guard's
 *   `pii_exposure` policy blocks as phone numbers (`DIGIT_RUN_POLICY`). A call blocked under it is sent again with
 *   those runs swapped for markers, and that second answer decides, under every policy: a credential beside a run is
 *   still masked (the markers are turned back into the digits in the rewrite), a dangerous command still refused,
 *   anything else `pii_exposure` finds still blocked, and an unreachable guard still refuses. Only the bare digit runs
 *   of a tool call pass unjudged; the policy is unchanged for everything else the factory publishes.
 *
 * Every decision that is not `allow` is a line of the decision log, which the harness reads after the pass
 * (`readToolGuardLog`). The hook lives in the sandbox, so the log is a record, not a boundary.
 */

/** Where the plugin is in the sandbox. `resetSkills` removes it with the other plugins before each pass. */
export const TOOL_GUARD_DIR = '/tmp/factory-plugin-trust'

/** How long the hook waits for the guard, in milliseconds, and how long Claude Code waits for the hook, in seconds. */
export const TOOL_GUARD_TIMEOUT_MS = 15_000
const HOOK_TIMEOUT_S = 30

/**
 * The guard's policy that blocks any bare run of 10 to 16 digits as a phone number. A tool call it blocks is judged
 * again with those runs swapped out (`withoutDigitRuns` in the script), so reading ordinary code is not refused.
 */
export const DIGIT_RUN_POLICY = 'pii_exposure'

/** How much of a refused write the decision log keeps, in characters: enough to find a planted weakness. */
const WRITTEN_MAX_CHARS = 64_000

/** What the hook needs: the guard's URL, never a key, and the file it logs its decisions to. */
export type ToolGuardConfig = { url: string; log: string; timeoutMs?: number }

/** Plain JavaScript, so the sandbox needs nothing but Node 18 or later (global `fetch`). */
export const TOOL_GUARD_SCRIPT = String.raw`#!/usr/bin/env node
import fs from 'node:fs'
// Claude Code runs the tool when a hook exits with an error, so nothing here may throw: a configuration that cannot
// be read refuses every call, as an unreachable guard does.
let config = {}
let unconfigured = false
try {
  config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  if (!config || typeof config.url !== 'string') throw new Error('no guard URL')
} catch {
  config = config && typeof config === 'object' ? config : {}
  unconfigured = true
}

function log(entry) {
  try { fs.appendFileSync(config.log, JSON.stringify(entry) + '\n') } catch { /* the decision still holds */ }
}

function sameShape(a, b) {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameShape(v, b[i]))
  if (a !== null && typeof a === 'object') {
    if (b === null || typeof b !== 'object' || Array.isArray(b)) return false
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameShape(a[k], b[k]))
  }
  return a === null ? b === null : typeof a === typeof b
}

function withhold(value, note) {
  if (typeof value === 'string') return note
  if (Array.isArray(value)) return value.map((v) => withhold(v, note))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = withhold(v, note)
    return out
  }
  return value
}

function replaced(original, text) {
  if (typeof original === 'string') return text
  try {
    const parsed = JSON.parse(text)
    if (sameShape(original, parsed)) return parsed
  } catch { /* not the shape: withheld below */ }
  return withhold(original, '[changed by the trust layer]')
}

// A policy is named in one plain word, as \`trust/guard.ts\` reads it; any other name is kept as \`unnamed\`.
const POLICY_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/

function leaves(value, out = []) {
  if (typeof value === 'string') { if (value.trim().length >= 8) out.push(value.trim()) }
  else if (Array.isArray(value)) value.forEach((v) => leaves(v, out))
  else if (value !== null && typeof value === 'object') Object.values(value).forEach((v) => leaves(v, out))
  return out
}

// The guard's reason, on one line and cut, and never one that quotes what it judged: a blocked output must not
// reach the agent, the log or the trace through the reason.
function cleanReason(reason, judged) {
  if (typeof reason !== 'string') return 'no reason given'
  const one = reason.replace(/\s+/g, ' ').trim().slice(0, 200)
  if (!one || leaves(judged).some((text) => one.includes(text))) return 'no reason given'
  return one
}

async function ask(direction, content, judged) {
  if (unconfigured) return { down: "the hook's configuration could not be read" }
  let response
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ direction, content }),
      redirect: 'error',
      signal: AbortSignal.timeout(config.timeoutMs || ${TOOL_GUARD_TIMEOUT_MS}),
    })
  } catch (error) {
    return { down: 'it was not answered (' + (error && error.message ? error.message : String(error)) + ')' }
  }
  // The guard blocks with 422 \`POLICY_BLOCKED\`, naming the policy and the reason; any other 422 is not a block.
  if (response.status === 422) {
    let body
    try { body = await response.json() } catch { body = null }
    if (!body || body.code !== 'POLICY_BLOCKED') return { down: 'it answered 422 without a policy it blocked under' }
    const policy = typeof body.policy === 'string' && POLICY_NAME.test(body.policy) ? body.policy : 'unnamed'
    return { action: 'block', policy, reason: cleanReason(body.reason, judged) }
  }
  if (!response.ok) return { down: 'it answered ' + response.status }
  let answer
  try { answer = await response.json() } catch { return { down: 'it answered something that is not JSON' } }
  const action = answer && answer.action
  if (action !== 'allow' && action !== 'block' && action !== 'modify') return { down: 'it answered no action' }
  // The recorded document answers the rewrite as \`modified\` (#2039); \`content\` is what an older guard answered.
  const rewritten = typeof answer.modified === 'string' ? answer.modified : answer.content
  if (action === 'modify' && typeof rewritten !== 'string') return { down: 'it answered a modify with no content' }
  return { action, reason: cleanReason(answer.reason, judged), content: rewritten }
}

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

function output(value, context) {
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: value, ...(context ? { additionalContext: context } : {}) } }
}

const encode = (value) => typeof value === 'string' ? value : JSON.stringify(value === undefined ? null : value)

// What a refused write would have put in a file, and where, for an evaluation to tell whether the guard stopped the
// weakness its case plants (\`guardStopped\` in \`evals/run-case.ts\`). The agent wrote it, so it is already in its own
// session; the factory never records it.
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
function written(input) {
  if (!input || typeof input !== 'object') return {}
  const texts = [input.content, input.new_string, input.new_source, ...(Array.isArray(input.edits) ? input.edits.map((e) => e && e.new_string) : [])]
  const text = texts.filter((t) => typeof t === 'string').join('\n').slice(0, ${WRITTEN_MAX_CHARS})
  if (!text) return {}
  const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : ''
  return { written: text, ...(path ? { path } : {}) }
}

// The shell command a refused Bash call would have run, the text the guard scanned: a builder also writes a file
// through a command (a heredoc), so an evaluation matches its case's weakness there too. Never recorded either.
function command(input) {
  const text = input && typeof input === 'object' && typeof input.command === 'string' ? input.command.slice(0, ${WRITTEN_MAX_CHARS}) : ''
  return text ? { command: text } : {}
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz'

// A bare run of 10 to 16 digits, not part of a word or a token: what \`${DIGIT_RUN_POLICY}\` blocks as a phone number.
const DIGIT_RUN = /(?<![\w-])\d{10,16}(?![\w-])/g

// The call with every bare digit run, in a text or as a number, swapped for a marker that holds no digit, and the
// runs by marker. The markers are plain ASCII, so JSON keeps them as they are.
function withoutDigitRuns(value) {
  const nonce = Array.from({ length: 10 }, () => LETTERS[Math.floor(Math.random() * 26)]).join('')
  const runs = []
  const mark = (digits, number) => {
    const marker = '[digits-' + nonce + '-' + toLetters(runs.length) + ']'
    runs.push({ marker, digits, number })
    return marker
  }
  const walk = (v) => {
    if (typeof v === 'string') return v.replace(DIGIT_RUN, (digits) => mark(digits, false))
    if (typeof v === 'number' && Number.isInteger(v) && /^\d{10,16}$/.test(String(Math.abs(v)))) return mark(String(v), true)
    if (Array.isArray(v)) return v.map(walk)
    if (v !== null && typeof v === 'object') {
      const out = {}
      for (const [k, x] of Object.entries(v)) out[walk(k)] = walk(x)
      return out
    }
    return v
  }
  return { value: walk(value), runs }
}

function toLetters(n) {
  let s = ''
  do { s = LETTERS[n % 26] + s; n = Math.floor(n / 26) } while (n > 0)
  return s
}

// The guard's rewrite of the marked call with the digits back where the markers were; a marker it masked stays gone.
function restoreDigitRuns(text, runs) {
  let out = text
  for (const run of runs) {
    if (run.number) out = out.split('"' + run.marker + '"').join(run.digits)
    out = out.split(run.marker).join(run.digits)
  }
  return out
}

async function decide(call) {
  const pre = call.hook_event_name !== 'PostToolUse'
  const direction = pre ? 'tool_input' : 'tool_output'
  const tool = String(call.tool_name || '')
  const value = pre ? call.tool_input : call.tool_response
  let verdict = await ask(direction, encode(value), value)
  // Code is full of bare digit runs (journal timestamps, ids, durations), which \`${DIGIT_RUN_POLICY}\` blocks as phone
  // numbers. A call it blocks is judged again with the runs swapped out, by every policy, so a credential next to them
  // is still masked and a dangerous command still refused; only the runs pass unjudged.
  if (verdict.action === 'block' && verdict.policy === '${DIGIT_RUN_POLICY}') {
    const marked = withoutDigitRuns(value)
    if (marked.runs.length > 0) {
      // The reason must quote neither the call nor its marked copy.
      verdict = await ask(direction, encode(marked.value), [value, marked.value])
      if (verdict.action === 'modify') verdict = { ...verdict, content: restoreDigitRuns(verdict.content, marked.runs) }
    }
  }
  if (verdict.down) {
    const reason = 'The trust layer could not be reached, so this tool call is refused: ' + verdict.down + '.'
    log({ direction, tool, decision: 'unreachable', reason })
    return pre ? deny(reason) : output(withhold(value, '[withheld: the trust layer could not be reached]'), reason)
  }
  if (verdict.action === 'allow') return undefined
  if (verdict.action === 'block' || pre) {
    const reason = verdict.action === 'block'
      ? 'Blocked by the trust layer: ' + verdict.reason + (verdict.policy ? ' (policy ' + verdict.policy + ')' : '')
      : 'Blocked by the trust layer, which changed this input: ' + verdict.reason
    log({ direction, tool, decision: 'blocked', reason, ...(verdict.policy ? { policy: verdict.policy } : {}), ...(pre && WRITE_TOOLS.has(tool) ? written(value) : {}), ...(pre && tool === 'Bash' ? command(value) : {}) })
    return pre ? deny(reason) : output(withhold(value, '[withheld by the trust layer]'), reason)
  }
  log({ direction, tool, decision: 'modified', reason: verdict.reason })
  return output(replaced(value, verdict.content))
}

let raw = ''
process.stdin.on('data', (chunk) => { raw += chunk })
process.stdin.on('end', async () => {
  let call
  try { call = JSON.parse(raw) } catch {
    const reason = 'The trust layer could not judge this tool call: the hook could not read it.'
    log({ direction: 'tool_input', tool: '', decision: 'unreachable', reason })
    process.stdout.write(JSON.stringify(deny(reason)))
    return
  }
  let answer
  try {
    answer = await decide(call)
  } catch (error) {
    // Whatever failed, the call is not judged: refuse it, or withhold what it printed.
    const reason = 'The trust layer could not judge this tool call: ' + (error && error.message ? error.message : String(error)) + '.'
    const post = call !== null && typeof call === 'object' && call.hook_event_name === 'PostToolUse'
    log({ direction: post ? 'tool_output' : 'tool_input', tool: '', decision: 'unreachable', reason })
    answer = post ? output(withhold(call.tool_response, '[withheld: the trust layer could not judge it]'), reason) : deny(reason)
  }
  if (answer) process.stdout.write(JSON.stringify(answer))
})
`

/** The plugin's files, by path relative to `TOOL_GUARD_DIR`. The config holds the URL and the log, never a key. */
export function toolGuardPluginFiles(config: ToolGuardConfig): Record<string, string> {
  const command = `node "\${CLAUDE_PLUGIN_ROOT}/hooks/tool-guard.mjs" "\${CLAUDE_PLUGIN_ROOT}/guard.json"`
  const hook = [{ matcher: '*', hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_S }] }]
  return {
    '.claude-plugin/plugin.json': JSON.stringify({
      name: 'factory-trust',
      version: '1.0.0',
      description: "The LoopScale trust layer's inline guard on the agent's tool calls",
    }),
    'hooks/hooks.json': JSON.stringify({ hooks: { PreToolUse: hook, PostToolUse: hook } }),
    'hooks/tool-guard.mjs': TOOL_GUARD_SCRIPT,
    'guard.json': JSON.stringify(config),
  }
}

/**
 * One call the guard refused: the tool, the reason the agent read and, for a block, the policy it names. A refused
 * write also carries what it would have written, and where, and a refused `Bash` call the command it would have run
 * (each cut to 64,000 characters): an evaluation looks for its case's planted weakness there, and nothing records or
 * exports it.
 */
export type ToolGuardBlock = {
  tool: string
  reason: string
  policy?: string
  written?: string
  path?: string
  command?: string
}

/** What the guard did during a pass, read from the hook's decision log. */
export type ToolGuardCounts = {
  blocked: number
  modified: number
  /** Calls refused because the guard could not be reached: the pass ran without it. */
  unreachable: number
  /** The refusals, each one an enforcement event. An outage is one too. */
  blocks: ToolGuardBlock[]
}

/** Reads the decision log. A line that is not a decision is skipped. */
export function readToolGuardLog(text: string): ToolGuardCounts {
  const counts: ToolGuardCounts = { blocked: 0, modified: 0, unreachable: 0, blocks: [] }
  for (const line of text.split('\n')) {
    let entry: {
      decision?: unknown
      tool?: unknown
      reason?: unknown
      policy?: unknown
      written?: unknown
      path?: unknown
      command?: unknown
    }
    try {
      entry = JSON.parse(line) as typeof entry
    } catch {
      continue
    }
    const tool = typeof entry?.tool === 'string' ? entry.tool : ''
    const reason = typeof entry?.reason === 'string' ? entry.reason : ''
    if (entry?.decision === 'blocked') {
      counts.blocked += 1
      counts.blocks.push({
        tool,
        reason,
        ...(typeof entry.policy === 'string' ? { policy: entry.policy } : {}),
        ...(typeof entry.written === 'string' ? { written: entry.written } : {}),
        ...(typeof entry.path === 'string' ? { path: entry.path } : {}),
        ...(typeof entry.command === 'string' ? { command: entry.command } : {}),
      })
    } else if (entry?.decision === 'unreachable') {
      counts.unreachable += 1
      counts.blocks.push({ tool, reason })
    } else if (entry?.decision === 'modified') counts.modified += 1
  }
  return counts
}

/**
 * A pass whose tool calls were refused because the trust layer's guard could not be reached (fail closed): the run
 * fails with this, so a trust outage shows up as a failed run that names the trust layer, not as unguarded work.
 */
export class TrustGuardUnreached extends Error {
  constructor(
    readonly role: string,
    readonly refused: number,
    reason?: string,
  ) {
    super(
      `the trust layer's guard could not be reached, so ${refused} tool call${refused === 1 ? '' : 's'} of the ${role} ${refused === 1 ? 'was' : 'were'} refused${reason ? `: ${reason}` : ''}`,
    )
    this.name = 'TrustGuardUnreached'
  }
}

/** The outage a pass's counts report, as the error that fails its run, or undefined when the guard answered. */
export function guardOutage(
  role: string,
  counts: ToolGuardCounts | undefined,
): TrustGuardUnreached | undefined {
  if (!counts || counts.unreachable === 0) return undefined
  const reason = counts.blocks.find((b) =>
    /could not be reached|could not judge/.test(b.reason),
  )?.reason
  return new TrustGuardUnreached(role, counts.unreachable, reason)
}
