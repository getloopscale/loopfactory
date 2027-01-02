import { randomUUID } from 'node:crypto'

import { assertSafeName, type HarnessOptions } from './engine-models'
import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'

import {
  assertSessionId,
  KILLED,
  type ProviderRefusal,
  refusalFields,
  refusalOfStatus,
  executeAgent,
  pinnedCli,
  PROMPT_FILE,
  answerFields,
  cacheCounts,
  costsAgree,
  type ModelUsage,
  primaryModel,
  sum,
  tokenCounts,
  type CodingHarness,
  type HarnessInput,
  type HarnessResult,
  watched,
} from './harness'
import { claudeCost, type ClaudeUsage } from './claude-cost'
import { installClaude } from './skill-install'
import { claudeEvents, type AgentEvent } from './transcript'
import type { EgressRule } from './sandbox'
import { readToolGuardLog, type ToolGuardCounts } from '../agents/hooks/tool-guard'

/**
 * The trust layer's inline guard on Claude Code's tool calls (#1957): the guard's URL, which the hook in the sandbox
 * calls, and the firewall rule that signs it with the console key. The key is only in `egress`, on the factory's side.
 */
export type ClaudeToolGuard = { url: string; egress: EgressRule[] }

/**
 * Reads and removes the hook's decision log; no log is a pass the guard let through whole. A log that is there and
 * cannot be read throws, naming the trust layer: counting nothing would hide an outage the run must fail for.
 */
async function guardCounts(backend: SandboxBackend, log: string): Promise<ToolGuardCounts> {
  const read = await backend.execute(`if [ -e ${log} ]; then cat ${log} && rm -f ${log}; fi`)
  if (read.exitCode !== 0) {
    throw new Error(
      `the trust layer's decisions for the pass could not be read: ${read.stderr.trim().slice(0, 200)}`,
    )
  }
  return readToolGuardLog(read.stdout)
}

/**
 * The Claude Code the factory installs in every sandbox. Pinned, so a run never meets a CLI the factory was
 * not tested with, and installed by the harness, so a sandbox image does not have to carry it: the Docker
 * image is plain Node, and a run there found no `claude` at all (getloopscale/loopfactory#1).
 */
export const CLAUDE_CODE_VERSION = '2.1.319'
const cli = pinnedCli('claude', '@anthropic-ai/claude-code', CLAUDE_CODE_VERSION)
/** Claude Code's sessions, under `$HOME`; its login is not here. */
export const CLAUDE_SESSION_FOLDER = '.claude/projects'
const CLAUDE = '$HOME/.local/bin/claude'
/** The exit code of a command the factory's timeout killed. */
const TIMED_OUT = 124

/**
 * How Claude Code pays for its requests: a Console API key, or the owner's subscription through
 * the one-year token `claude setup-token` prints. Either way the secret stays with the factory.
 */
export type ClaudeCredential = { kind: 'api-key' | 'subscription'; secret: string }

/**
 * The firewall rule that signs Claude Code's requests. An API key travels as `x-api-key`; the
 * subscription token as the bearer token Claude Code itself sends for it.
 */
export function anthropicEgress(credential: ClaudeCredential): {
  domain: string
  headers: Record<string, string>
} {
  const headers: Record<string, string> =
    credential.kind === 'api-key'
      ? { 'x-api-key': credential.secret }
      : { authorization: `Bearer ${credential.secret}` }
  return { domain: 'api.anthropic.com', headers }
}

/**
 * What the interactive CLI asks at its start besides the API (#1120): reachable, with no credential attached, since
 * the API rule already signs the requests that need one. A headless pass never asks it.
 */
export const CLAUDE_INTERACTIVE_EGRESS: readonly { domain: string }[] = [
  { domain: 'platform.claude.com' },
]

/**
 * Picks the credential from the environment. `FACTORY_CLAUDE_AUTH` chooses when both are set;
 * otherwise the subscription token wins over the API key, and a missing credential is an error
 * that names both.
 */
export function claudeCredentialFromEnv(env: NodeJS.ProcessEnv): ClaudeCredential {
  const apiKey = env.ANTHROPIC_API_KEY
  const token = env.CLAUDE_CODE_OAUTH_TOKEN
  // An empty override is unset: `.env.example` leaves it blank.
  const wanted = env.FACTORY_CLAUDE_AUTH || undefined
  if (wanted !== undefined && wanted !== 'api-key' && wanted !== 'subscription') {
    throw new Error(`FACTORY_CLAUDE_AUTH must be api-key or subscription, got ${wanted}`)
  }
  const kind = wanted ?? (token ? 'subscription' : apiKey ? 'api-key' : undefined)
  const secret = kind === 'api-key' ? apiKey : token
  if (!kind || !secret) {
    throw new Error(
      kind === 'subscription'
        ? 'CLAUDE_CODE_OAUTH_TOKEN is not set (run `claude setup-token`)'
        : 'CLAUDE_CODE_OAUTH_TOKEN is not set (run `claude setup-token`), and neither is ANTHROPIC_API_KEY',
    )
  }
  return { kind, secret }
}

/**
 * Claude Code in headless mode. The secret never enters the sandbox: the environment carries a
 * placeholder, and the firewall attaches the real one on the way out. Permissions are skipped
 * because the sandbox is the boundary (a microVM with an explicit egress allowlist and no
 * secrets), and a headless run has nobody to answer a prompt.
 */
/** `--tools` leaves the agent only these built-ins, so there is no shell to run a checkout's code with. */
const READ_ONLY_TOOLS = 'Read,Grep,Glob'

function permissionFlags(input: HarnessInput): string {
  if (input.readFilesOnly) {
    // `dontAsk` denies a read outside the working directory unless it is named here.
    const dirs = (input.readDirs ?? []).map((d) => {
      if (!/^\/[\w./-]+$/.test(d)) throw new Error(`readable directory "${d}" is not a plain path`)
      return ` --add-dir ${d}`
    })
    return `--tools ${READ_ONLY_TOOLS} --allowedTools ${READ_ONLY_TOOLS} --permission-mode dontAsk${dirs.join('')}`
  }
  return input.ask ? '--permission-mode plan' : '--dangerously-skip-permissions'
}

export function claudeCodeHarness(
  credential: ClaudeCredential,
  options: HarnessOptions = {},
  guard?: ClaudeToolGuard,
): CodingHarness {
  // Both are checked here because they end up in a command line, whatever put them there.
  const model = options.model ? ` --model ${assertSafeName(options.model, 'model')}` : ''
  const effort = options.effort ? ` --effort ${assertSafeName(options.effort, 'effort')}` : ''
  const variable = credential.kind === 'api-key' ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN'

  async function invoke(backend: SandboxBackend, input: HarnessInput, flags: string) {
    const live = input.live && watched(backend, input) ? input.live : undefined
    if (!live) await backend.uploadFile(PROMPT_FILE, input.prompt)
    const log = guard ? `/tmp/factory-tool-guard-${randomUUID()}.jsonl` : undefined
    const plugin = await installClaude(
      backend,
      input.role,
      input.skills,
      guard && log ? { url: guard.url, log } : undefined,
    )
    const guarded = async (result: HarnessResult): Promise<HarnessResult> =>
      log ? { ...result, toolGuard: await guardCounts(backend, log) } : result
    const verified = await cli.verify(backend, input)
    // A watched run prints one event per line, and its last line is the same result `json` prints.
    const format = watched(backend, input) ? 'stream-json --verbose' : 'json'
    const inbox = live ? await openInbox(backend, input.prompt, live) : undefined
    // `cwd` is quoted, so a directory with a space or a shell character is still one argument.
    let result: Awaited<ReturnType<typeof executeAgent>>
    const events = inbox ? (line: string) => inbox.seen(line) : claudeEvents
    const seenSession = (line: string) => {
      const id = sessionOf(line)
      if (id) lastSession = id
      return events(line)
    }
    let lastSession: string | undefined
    try {
      result = await executeAgent(
        backend,
        `cd ${shellEscapePosix(input.cwd)} && ${verified}${inbox ? `${inbox.reader} | ` : ''}${variable}=placeholder-not-a-secret CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 `,
        `${CLAUDE} -p ${inbox ? '--input-format stream-json ' : ''}--output-format ${format} ${permissionFlags(input)}${model}${effort}${plugin}${flags}`,
        input,
        seenSession,
        !inbox,
      )
    } finally {
      // Whatever ended the pass (a timeout, a dead sandbox), the `tail` and the inbox files do not outlive it.
      inbox?.end()
    }
    if (inbox?.cancelled()) {
      return guarded({
        ok: false,
        summary: 'Stopped.',
        ...(lastSession ? { sessionId: lastSession } : {}),
      })
    }
    return guarded(parseClaudeResult(result.exitCode, resultLine(result.stdout), result.stderr))
  }

  return {
    name: 'claude-code',
    sessionFolder: CLAUDE_SESSION_FOLDER,
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    egress: async () => [anthropicEgress(credential), ...(guard?.egress ?? [])],
    toolGuarded: guard !== undefined,
    interactiveEgress: () => [...CLAUDE_INTERACTIVE_EGRESS],

    async prepare(backend) {
      await cli.prepare(backend)
    },
    run: (backend, input) => invoke(backend, input, ''),
    resume: async (backend, sessionId, input) =>
      invoke(backend, input, ` --resume ${assertSessionId(sessionId)}`),
    // A person is at the keyboard, so the permission prompts stay on.
    interactive: (sessionId) =>
      `${variable}=placeholder-not-a-secret CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 ${CLAUDE} --resume ${assertSessionId(sessionId)}${model}${effort}`,
  }
}

/** The session id a line of Claude's stream names, when it names one. */
function sessionOf(line: string): string | undefined {
  try {
    const value: unknown = JSON.parse(line)
    const id = (value as { session_id?: unknown } | null)?.session_id
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}

/** One message as Claude Code reads it on its input: a JSON line, never text in a shell. */
export function userLine(text: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`
}

/**
 * The file a pass reads its input from, `tail -f` feeding Claude Code (`SandboxBackend` cannot write to a running
 * command's stdin). The prompt is the first line; a message is appended by file. The input is closed, which ends
 * the pass, once every line written has had its `result`, or once a `result` is followed by `RESULT_QUIET_MS` of
 * silence with no message on its way: Claude Code answers a line it read while it worked together with the one it
 * was working on, so two lines can get one `result` (#772).
 */
export const RESULT_QUIET_MS = 3_000

async function openInbox(
  backend: SandboxBackend,
  prompt: string,
  live: NonNullable<HarnessInput['live']>,
) {
  const path = `/tmp/factory-inbox-${randomUUID()}.jsonl`
  const reader = `tail -n +1 -f ${path}`
  await backend.uploadFile(path, userLine(prompt))
  let sent = 1
  let results = 0
  let closed = false
  let appended = 0
  let cancelled = false
  let writing = 0
  let quiet: ReturnType<typeof setTimeout> | undefined

  const stopWaiting = () => {
    if (quiet) clearTimeout(quiet)
    quiet = undefined
  }
  // A `result` that came while a line was written may cover it: the quiet window starts once the write is over.
  let resultWhileWriting = false
  const waitForQuiet = () => {
    stopWaiting()
    if (writing > 0) resultWhileWriting = true
    else quiet = setTimeout(close, RESULT_QUIET_MS)
  }
  const close = () => {
    stopWaiting()
    if (closed) return
    closed = true
    // Anchored, so it matches the `tail` process and not the shell whose command line holds the same words.
    void backend
      .execute(`pkill -f '^${reader.replace('+', '\\+')}$'; rm -f ${path} ${path}.*`)
      .catch(() => undefined)
  }
  live.attach({
    interrupts: false,
    async send(text) {
      if (closed) return 'ended'
      // Counted before the write, so a result that arrives meanwhile does not close the input.
      sent += 1
      writing += 1
      // A line on its way needs a `result` of its own, so a quiet window that started before it does not close.
      stopWaiting()
      const file = `${path}.${(appended += 1)}`
      try {
        await backend.uploadFile(file, userLine(text))
        const appendedOk = await backend.execute(`cat ${file} >> ${path} && rm -f ${file}`)
        if (appendedOk.exitCode !== 0) throw new Error(appendedOk.stderr)
      } catch (error) {
        sent -= 1
        if (results >= sent) close()
        throw error
      } finally {
        writing -= 1
        if (writing === 0 && resultWhileWriting && !closed) {
          resultWhileWriting = false
          waitForQuiet()
        }
      }
      // The input closed while the line was written (the pass ended or was stopped): nobody read it.
      if (closed) return 'ended'
      return 'delivered'
    },
    async cancel() {
      cancelled = true
      close()
      // `[c]` keeps the pattern from matching this command's own shell.
      await backend.execute(`pkill -f '[c]laude -p'`).catch(() => undefined)
    },
  })
  return {
    cancelled: () => cancelled,
    reader,
    seen(line: string): AgentEvent[] {
      if (!isResult(line)) {
        // Claude is still at work, on a line it read after the last `result`: its own `result` will come.
        stopWaiting()
        resultWhileWriting = false
      } else {
        results += 1
        if (results >= sent) close()
        else waitForQuiet()
      }
      return claudeEvents(line)
    },
    end: close,
  }
}

/**
 * The result in what Claude printed: the last `result` line of a stream, or all of it when it printed
 * one JSON document (`--output-format json`) or something that is not JSON at all.
 */
export function resultLine(stdout: string): string {
  const lines = stdout.trim().split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    // The keys come in no fixed order, so the line is read, not matched by its first characters.
    if (isResult(lines[i])) return lines[i]
  }
  return stdout
}

function isResult(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line)
    return (
      typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'result'
    )
  } catch {
    return false
  }
}

/**
 * The model Claude Code reports using: its name when exactly one, null when it reports several (the pass has no
 * single model, and the configured one is not claimed for it), undefined when it reports none. With a measured
 * breakdown of several, the one that took most of the cost (`primaryModel`, #2017).
 */
function ranModel(
  usage: Record<string, unknown> | undefined,
  breakdown: ModelUsage[] | undefined,
): string | null | undefined {
  const names = Object.keys(usage ?? {})
  if (names.length === 0) return undefined
  if (names.length === 1) return names[0]
  return (breakdown && primaryModel(breakdown)) ?? null
}

const measured = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

/**
 * What each model of Claude Code's `modelUsage` took, in its own fields (`costUSD`, `inputTokens`, `outputTokens`,
 * `cacheReadInputTokens`, `cacheCreationInputTokens`). Undefined when it names no model, when any model has no
 * measured cost, or when the costs do not add up to `total_cost_usd`: a breakdown that cannot be trusted whole is not
 * kept in part, and no share is ever estimated.
 */
function modelBreakdown(
  usage: Record<string, unknown> | undefined,
  totalCost: number | undefined,
): ModelUsage[] | undefined {
  const entries = Object.entries(usage ?? {})
  if (entries.length === 0) return undefined
  const out: ModelUsage[] = []
  for (const [model, value] of entries) {
    if (!model.trim() || typeof value !== 'object' || value === null) return undefined
    const v = value as Record<string, unknown>
    if (!measured(v.costUSD)) return undefined
    const tokensIn = sum(v.inputTokens, v.cacheReadInputTokens, v.cacheCreationInputTokens)
    out.push({
      model,
      costUsd: v.costUSD,
      ...(tokensIn === undefined ? {} : { tokensIn }),
      ...(measured(v.outputTokens) ? { tokensOut: v.outputTokens } : {}),
      ...(measured(v.cacheReadInputTokens) ? { cacheReadTokens: v.cacheReadInputTokens } : {}),
      ...(measured(v.cacheCreationInputTokens)
        ? { cacheCreationTokens: v.cacheCreationInputTokens }
        : {}),
    })
  }
  return costsAgree(out, totalCost) ? out : undefined
}

export function parseClaudeResult(exitCode: number, stdout: string, stderr: string): HarnessResult {
  try {
    const parsed = JSON.parse(stdout) as {
      is_error?: boolean
      result?: string
      total_cost_usd?: number
      modelUsage?: Record<string, unknown>
      usage?: {
        input_tokens?: number
        cache_creation_input_tokens?: number
        cache_read_input_tokens?: number
        output_tokens?: number
      }
      session_id?: string
      /** The HTTP status of the API error that ended the pass, null when none did. */
      api_error_status?: number | null
    }
    const { summary, answer } = answerFields(String(parsed.result ?? ''))
    const breakdown = modelBreakdown(parsed.modelUsage, parsed.total_cost_usd)
    const model = ranModel(parsed.modelUsage, breakdown)
    // A run killed by the timeout after it printed its result had finished: a command it left in the
    // background kept the process alive past its last word, and the checks still judge the work.
    const ok = (exitCode === 0 || exitCode === TIMED_OUT) && parsed.is_error !== true
    const refusal = ok ? undefined : claudeRefusal(exitCode, parsed.api_error_status)
    if (!ok) logLimitWithoutStatus(exitCode, parsed.api_error_status, summary)
    return {
      ok,
      summary,
      ...(answer === undefined ? {} : { answer }),
      // On `--resume` this is the session's running total; it becomes this pass's cost where it is booked
      // (`passCostOf` in `session-cost.ts`, #1783).
      costUsd: parsed.total_cost_usd,
      ...(model !== undefined ? { model } : {}),
      // Like the cost, on `--resume` the session's running totals per model, made this pass's in `passCostOf`.
      ...(breakdown ? { modelUsage: breakdown } : {}),
      ...tokenCounts(
        // Input counts what the agent read, cached or not.
        sum(
          parsed.usage?.input_tokens,
          parsed.usage?.cache_creation_input_tokens,
          parsed.usage?.cache_read_input_tokens,
        ),
        parsed.usage?.output_tokens,
      ),
      // The cached part of that input, apart, for LoopTrace's cache share (#1897).
      ...cacheCounts(
        parsed.usage?.cache_read_input_tokens,
        parsed.usage?.cache_creation_input_tokens,
      ),
      ...(parsed.session_id ? { sessionId: parsed.session_id } : {}),
      ...refusalFields(refusal, summary),
      ...(!ok && exitCode === TIMED_OUT ? { timedOut: true } : {}),
    }
  } catch {
    const tail = (stderr || stdout).trim().slice(-1000)
    return {
      ok: false,
      summary: `claude exited ${exitCode} without a JSON result: ${tail}`,
      ...streamUsage(stdout),
      ...(exitCode === TIMED_OUT ? { timedOut: true } : {}),
      // With no result there is no API status: only a kill is the environment's.
      ...refusalFields(exitCode === KILLED ? 'transient' : undefined, tail),
    }
  }
}

type StreamMessage = { model?: string; usage: ClaudeUsage }

/** The message of one `assistant` event of a stream, or undefined when the line is not one. */
function assistantMessage(line: string): (StreamMessage & { id?: string }) | undefined {
  if (!line.startsWith('{')) return undefined
  let event: { type?: unknown; message?: { id?: unknown; model?: unknown; usage?: unknown } }
  try {
    event = JSON.parse(line) as typeof event
  } catch {
    return undefined
  }
  const message = event.message
  if (event.type !== 'assistant' || typeof message?.usage !== 'object' || !message.usage)
    return undefined
  return {
    usage: message.usage as ClaudeUsage,
    ...(typeof message.id === 'string' ? { id: message.id } : {}),
    ...(typeof message.model === 'string' ? { model: message.model } : {}),
  }
}

/**
 * What a stream with no result used, from the `usage` of its `assistant` events (#1796): the tokens, the model
 * as `ranModel` reads it, and a cost estimated from the rates of `claude-cost.ts` when every message has one.
 * Claude Code prints a message once for each of its blocks, with the same usage, so each message counts once.
 */
function streamUsage(stdout: string): Partial<HarnessResult> {
  const messages = new Map<string, StreamMessage>()
  stdout.split('\n').forEach((line, index) => {
    const message = assistantMessage(line.trim())
    if (message) messages.set(message.id ?? `line ${index}`, message)
  })
  if (messages.size === 0) return {}
  let tokensIn: number | undefined
  let tokensOut: number | undefined
  let cacheRead: number | undefined
  let cacheCreation: number | undefined
  let costUsd: number | undefined = 0
  const models = new Set<string | undefined>()
  for (const { model, usage } of messages.values()) {
    models.add(model)
    tokensIn = sum(
      tokensIn,
      sum(usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens),
    )
    tokensOut = sum(tokensOut, usage.output_tokens)
    cacheRead = sum(cacheRead, usage.cache_read_input_tokens)
    cacheCreation = sum(cacheCreation, usage.cache_creation_input_tokens)
    const cost = claudeCost(model, usage)
    costUsd = cost === undefined || costUsd === undefined ? undefined : costUsd + cost
  }
  const [only] = models
  return {
    ...tokenCounts(tokensIn, tokensOut),
    ...cacheCounts(cacheRead, cacheCreation),
    ...(models.size > 1 ? { model: null } : only !== undefined ? { model: only } : {}),
    ...(costUsd !== undefined ? { costUsd, costEstimated: true } : {}),
  }
}

/** Claude Code's words for an account's limit, as its own message prints them ("You've hit your limit"). */
const LIMIT_TEXT = /\bhit your (?:\w+ )?limit\b|\busage limit\b/i

/**
 * A failed pass whose words name the account's limit with no API status. It stays a failure of the work, since the
 * words alone never decide a refusal (#1045), but it gets an event of its own, so a real limit Claude Code reports
 * without `api_error_status` shows up in the log instead of only as a task handed to a person (#1063).
 */
function logLimitWithoutStatus(exitCode: number, status: unknown, text: string): void {
  if (typeof status === 'number' || !LIMIT_TEXT.test(text)) return
  console.warn(
    JSON.stringify({ event: 'claude_limit_without_status', exitCode, text: text.slice(0, 300) }),
  )
}

/** The provider's refusal of a failed pass, from the API status Claude Code reports or a kill of its process. */
function claudeRefusal(exitCode: number, status: unknown): ProviderRefusal | undefined {
  const refusal = refusalOfStatus(typeof status === 'number' ? status : undefined)
  return refusal ?? (exitCode === KILLED ? 'transient' : undefined)
}
