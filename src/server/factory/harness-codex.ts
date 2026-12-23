import { assertSafeName, codexAuthPreference, type HarnessOptions } from './engine-models'
import { existsSync } from 'node:fs'
import { codexCost, codexPrice, validCounts } from './codex-cost'
import { refreshCodexModels } from './codex-models'

import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'

import type { FetchLike } from '../github/app'

import {
  codexHomeOf,
  freshCodexLogin,
  hasCodexLogin,
  markCodexRefused,
  renewCodexLogin,
  type CodexLogin,
} from './codex-auth'

import {
  assertSessionId,
  KILLED,
  type ProviderRefusal,
  refusalFields,
  refusalOfStatus,
  executeAgent,
  PROMPT_FILE,
  SUMMARY_MAX,
  sum,
  tokenCounts,
  type CodingHarness,
  type HarnessInput,
  type HarnessResult,
  watched,
} from './harness'
import { codexEvents } from './transcript'
import type { EgressRule } from './sandbox'

/** Pinned so a new release cannot change what a run does. */
export const CODEX_VERSION = '0.166.0'

/** Codex's sessions, under `$HOME`; its login (`.codex/auth.json`) is outside it. */
export const CODEX_SESSION_FOLDER = '.codex/sessions'
const CODEX = '$HOME/.local/bin/codex'
/** The hosts the egress rules sign: the API for a key, ChatGPT for a subscription. */
const API_DOMAIN = 'api.openai.com'
const SUBSCRIPTION_DOMAIN = 'chatgpt.com'
const AUTH_FILE = '$HOME/.codex/auth.json'

/**
 * How Codex pays. An API key signs calls to the OpenAI API. A subscription is the factory's own ChatGPT
 * login, kept in `home` (see `codex-auth.ts`), which the Setup page makes.
 */
export type CodexCredential =
  { kind: 'api-key'; secret: string } | { kind: 'subscription'; home: string }

const NO_LOGIN = 'connect Codex from the Setup page'

/** Picks the credential from the environment, the API key first. */
export function codexCredentialFromEnv(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean = existsSync,
): CodexCredential {
  const apiKey = env.OPENAI_API_KEY
  const home = codexHomeOf(env)
  const wanted = codexAuthPreference(env)
  if (wanted !== undefined && wanted !== 'api-key' && wanted !== 'subscription') {
    throw new Error(`FACTORY_CODEX_AUTH must be api-key or subscription, got ${wanted}`)
  }
  const kind = wanted ?? (hasCodexLogin(env, exists) ? 'subscription' : undefined)
  if (kind === 'api-key') {
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set')
    return { kind, secret: apiKey }
  }
  if (kind === 'subscription') {
    if (!hasCodexLogin(env, exists)) throw new Error(`no Codex login in ${home} (${NO_LOGIN})`)
    return { kind, home }
  }
  throw new Error(`OPENAI_API_KEY is not set and there is no Codex login in ${home} (${NO_LOGIN})`)
}

/** A token with the original claims and a signature that verifies against nothing. */
const unsigned = (jwt: string) => `${jwt.split('.').slice(0, 2).join('.')}.c2lnbmF0dXJlLXJlbW92ZWQ`

/**
 * The `auth.json` a sandbox gets: claims Codex reads (plan, account), tokens that cannot be used.
 * The firewall adds the real bearer token on the way out.
 */
export function placeholderAuth(login: CodexLogin, now: () => number = Date.now): string {
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: unsigned(login.idToken),
      access_token: unsigned(login.accessToken),
      refresh_token: 'placeholder-not-a-secret',
      ...(login.accountId ? { account_id: login.accountId } : {}),
    },
    last_refresh: new Date(now()).toISOString(),
  })
}

/**
 * Codex in headless mode, `codex exec --json`. Codex's own sandbox is off because the microVM is
 * the boundary (and its sandbox needs kernel features the VM may not give it).
 */
export function codexHarness(
  credential: CodexCredential,
  io: { fetch?: FetchLike; now?: () => number } = {},
  options: HarnessOptions = {},
): CodingHarness {
  let login: CodexLogin | undefined
  // Both are checked here because they end up in a command line, whatever put them there.
  const model = options.model ? ` -m ${assertSafeName(options.model, 'model')}` : ''
  const effort = options.effort
    ? ` -c model_reasoning_effort=${assertSafeName(options.effort, 'effort')}`
    : ''

  const subscriptionLogin = async () =>
    credential.kind === 'subscription'
      ? (login ??= await freshCodexLogin({
          env: { FACTORY_CODEX_HOME: credential.home },
          ...(io.fetch ? { fetch: io.fetch as typeof fetch } : {}),
          ...(io.now ? { now: io.now } : {}),
        }))
      : undefined

  const authDeps = () => ({
    env: { FACTORY_CODEX_HOME: (credential as { home: string }).home },
    ...(io.fetch ? { fetch: io.fetch as typeof fetch } : {}),
    ...(io.now ? { now: io.now } : {}),
  })

  async function placeAuth(backend: SandboxBackend, current: CodexLogin) {
    await backend.uploadFile('/tmp/codex-auth.json', placeholderAuth(current, io.now))
    const placed = await backend.execute(
      `mkdir -p $HOME/.codex && mv /tmp/codex-auth.json ${AUTH_FILE} && chmod 600 ${AUTH_FILE}`,
    )
    if (placed.exitCode !== 0) throw new Error(`could not place the Codex login: ${placed.stderr}`)
  }

  /** One `codex exec` process, started for `prompt`, continuing `resume` when it is given. */
  function once(
    backend: SandboxBackend,
    input: HarnessInput,
    prompt: string,
    resume: string,
    seen?: (line: string) => void,
  ) {
    if (input.readFilesOnly) {
      throw new Error(
        "Codex cannot be started without a shell, so it cannot review a stranger's code",
      )
    }
    // `cwd` is quoted, and `resume` is checked to be a UUID.
    if (resume) assertSessionId(resume)
    return backend.uploadFile(PROMPT_FILE, prompt).then(() =>
      executeAgent(
        backend,
        `cd ${shellEscapePosix(input.cwd)} && ${credential.kind === 'api-key' ? 'OPENAI_API_KEY=placeholder-not-a-secret ' : ''}${CODEX} exec${resume ? ` resume ${resume}` : ''}${model}${effort} --skip-git-repo-check ${input.ask ? '--sandbox read-only' : '--dangerously-bypass-approvals-and-sandbox'} --json - < ${PROMPT_FILE}`,
        input,
        seen
          ? (line) => {
              seen(line)
              return codexEvents(line)
            }
          : codexEvents,
      ),
    )
  }

  async function invoke(backend: SandboxBackend, input: HarnessInput, resume: string) {
    if (input.live && watched(backend, input)) {
      return priced(await invokeLive(backend, input, input.live, resume), options.model)
    }
    const result = await once(backend, input, input.prompt, resume)
    return priced(parseCodexResult(result.exitCode, result.stdout, result.stderr), options.model)
  }

  /**
   * A pass an owner's message can reach. Codex reads its input to the end before it starts, so nothing reaches
   * a running turn: the message stops the process, and the same session is resumed with it once the process is
   * gone, so the session never has two writers.
   */
  async function invokeLive(
    backend: SandboxBackend,
    input: HarnessInput,
    live: NonNullable<HarnessInput['live']>,
    resume: string,
  ): Promise<CodexResult> {
    let session = resume
    let waiting: string | undefined
    let over = false
    let cancelled = false
    live.attach({
      interrupts: true,
      async send(text) {
        if (over) return 'ended'
        if (!session)
          throw new Error('the pass has not told its session yet, so it cannot be resumed')
        waiting = waiting === undefined ? text : `${waiting}\n\n${text}`
        // `[c]` keeps the pattern from matching this command's own shell.
        await backend.execute(`pkill -f '[c]odex exec'`)
        return 'delivered'
      },
      async cancel() {
        cancelled = true
        waiting = undefined
        await backend.execute(`pkill -f '[c]odex exec'`)
      },
    })
    let prompt = input.prompt
    let total: CodexResult | undefined
    try {
      for (;;) {
        // A stop that came before the process ran: there is nothing to end, and nothing is started.
        if (cancelled) return merged(total, { ok: false, summary: 'Stopped.' }, session)
        const run = await once(backend, input, prompt, session, (line) => {
          const id = threadOf(line)
          if (id) session = id
        })
        const parsed = parseCodexResult(run.exitCode, run.stdout, run.stderr)
        session = parsed.sessionId ?? session
        total = total ? merged(total, parsed, session) : parsed
        // Keep any completed usage, but a cancellation must not look like a provider refusal.
        if (cancelled) return merged(total, { ok: false, summary: 'Stopped.' }, session)
        const message = waiting
        waiting = undefined
        if (message === undefined) return total
        prompt = message
      }
    } finally {
      // However the pass ended, a message that comes later is not ours to resume.
      over = true
    }
  }

  return {
    name: 'codex',
    sessionFolder: CODEX_SESSION_FOLDER,
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),

    async egress(): Promise<EgressRule[]> {
      if (credential.kind === 'api-key') {
        return [
          {
            domain: API_DOMAIN,
            headers: { authorization: `Bearer ${credential.secret}` },
          },
        ]
      }
      const current = (await subscriptionLogin())!
      await refreshCodexModels(credential.home, CODEX_VERSION, async () => current, io.fetch)
      const { accessToken } = current
      return [{ domain: SUBSCRIPTION_DOMAIN, headers: { authorization: `Bearer ${accessToken}` } }]
    },

    async prepare(backend) {
      const install = await backend.execute(
        `npm i -g --prefix $HOME/.local @openai/codex@${CODEX_VERSION} 2>&1 | tail -3`,
        { timeoutMs: 180_000 },
      )
      const check = await backend.execute(`${CODEX} --version`)
      if (check.exitCode !== 0) {
        throw new Error(
          `codex did not install: ${(install.stdout || check.stderr).trim().slice(-300)}`,
        )
      }
      const current = await subscriptionLogin()
      if (current) await placeAuth(backend, current)
    },

    // An API key has no login to renew, so only a subscription gets the recovery.
    ...(credential.kind === 'subscription'
      ? {
          markRefused: (installed: string) => markCodexRefused(installed, authDeps().env),
          async reauthorize(backend: SandboxBackend, installed: string): Promise<EgressRule[]> {
            await markCodexRefused(installed, authDeps().env)
            login = await renewCodexLogin(installed, authDeps())
            await placeAuth(backend, login)
            return [
              {
                domain: SUBSCRIPTION_DOMAIN,
                headers: { authorization: `Bearer ${login.accessToken}` },
              },
            ]
          },
        }
      : {}),

    run: (backend, input) => invoke(backend, input, ''),
    resume: async (backend, sessionId, input) => invoke(backend, input, assertSessionId(sessionId)),
    interactive: (sessionId) =>
      `${credential.kind === 'api-key' ? 'OPENAI_API_KEY=placeholder-not-a-secret ' : ''}${CODEX} resume ${assertSessionId(sessionId)}${model}${effort}`,
  }
}

type CodexEvent = {
  type?: string
  thread_id?: string
  message?: string
  item?: { type?: string; text?: string; message?: string }
  error?: { message?: string }
  model?: string
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number }
}

/**
 * Reads the JSON lines `codex exec --json` prints: the thread id for `resume`, the last thing the
 * agent said as the summary, and a failure or quota stop in the agent's own words.
 */
/**
 * What Node prints to stderr about itself, which says nothing about why the agent stopped. A run that failed
 * was reported with only this ("EnvHttpProxyAgent is experimental"), and the real reason was lost.
 */
const NODE_NOISE = /^\(node:\d+\) |^\(Use `node --trace-/

export function cleaned(stderr: string): string {
  return stderr
    .split('\n')
    .filter((line) => !NODE_NOISE.test(line.trim()))
    .join('\n')
    .trim()
}

/** The exit code is the one fact that is always there: 137 is a kill, almost always for memory. */
function withExitCode(exitCode: number, text: string): string {
  const killed = exitCode === KILLED ? 'killed (most likely out of memory), ' : ''
  return text ? `${text} (${killed}exit ${exitCode})` : `${killed}exit ${exitCode}`
}

/**
 * The error types Codex reports in its own error events: the code of the provider's error body it quotes, or the
 * fixed words of its own error (`UsageLimitReached`, a stream that ended before the turn completed, a connection
 * that failed or dropped, a model at capacity, and the words Codex 0.166 prints for a provider's 5xx, which name
 * no status).
 */
const ERROR_TYPES: [RegExp, ProviderRefusal][] = [
  [
    /\b(?:usage_limit_reached|insufficient_quota)\b|(?:^|: )You['’]ve hit your usage limit/i,
    'quota',
  ],
  [/\btoken_expired\b/, 'unauthorized'],
  [
    /^(?:stream disconnected before completion|Connection failed:|Error while reading the server response:)|\bSelected model is at capacity\b|^socket hang up$|^We['’]re currently experiencing high demand\b/i,
    'transient',
  ],
]

/**
 * The HTTP status Codex quotes: `HTTP 401`, `unexpected status 401 Unauthorized`, `last status: 503`, a JSON body's
 * `"status": 401` or `"status":401`. A bare `(401)` is read only when the message names no status that way, so a
 * number in parentheses never shadows the status the message states, wherever each one stands.
 */
const NAMED_STATUS = /(?:\bHTTP\s+|\bstatus"?:\s*|\bstatus\s+)(\d{3})\b/i
const BARE_STATUS = /\((\d{3})\)/

/** The status one message quotes, its named form first. */
function statusOf(message: string): number | undefined {
  const status = (NAMED_STATUS.exec(message) ?? BARE_STATUS.exec(message))?.[1]
  return status === undefined ? undefined : Number(status)
}

/** The refusal one message of Codex's own says, by its error type or the status it quotes. */
function refusalOfMessage(message: string): ProviderRefusal | undefined {
  const typed = ERROR_TYPES.find(([type]) => type.test(message))?.[1]
  return typed ?? refusalOfStatus(statusOf(message))
}

/**
 * A stderr line that is Codex's own error: after its optional `ERROR:` or `Error:` prefix, or the tracing prefix it
 * logs its errors with (`2026-11-29T15:32:00.441182Z ERROR codex_api::endpoint: `), the line opens the way
 * Codex's errors open (a status it got, a retry limit, a failed request or the usage limit). A line that quotes the
 * status of something else (`fetch of https://example.com failed: HTTP 429`) is not.
 */
const CODEX_ERROR_LINE =
  /^(?:(?:ERROR|Error):\s*|\d{4}-\d\d-\d\dT[\d:.]+Z\s+ERROR\s+[\w:]+:\s*)?(?:(\{.*)$|unexpected status\b|HTTP\s+\d{3}\b|exceeded retry limit\b|request failed\b|You['’]ve hit your usage limit)/

/** The hosts Codex talks to, its egress rules: a line that names any other is about a request of someone else (#1074). */
const PROVIDER_DOMAINS = [API_DOMAIN, SUBSCRIPTION_DOMAIN]
/** A host: dotted labels ending in letters, so a version (`5.1`) or a time (`15:32:00.44Z`) is none, nor a trailing `.`. */
const HOST = String.raw`(?:[a-z0-9-]+\.)+[a-z]{2,}(?![\w-])`
const URL_IN_LINE = new RegExp(String.raw`\bhttps?:\/\/(${HOST})?[^\s"'()]*`, 'gi')
const BARE_HOST = new RegExp(String.raw`(?<![\w.@/-])${HOST}`, 'gi')

function isProviderHost(host: string): boolean {
  const name = host.toLowerCase()
  return PROVIDER_DOMAINS.some((domain) => name === domain || name.endsWith(`.${domain}`))
}

/** The hosts a line names: of each URL its host (never a file of its path), and every host written with no scheme. */
function hostsOf(line: string): string[] {
  const urlHosts = [...line.matchAll(URL_IN_LINE)].map(([, host]) => host ?? '')
  const bare = line.replace(URL_IN_LINE, ' ').match(BARE_HOST) ?? []
  return [...urlHosts, ...bare]
}

/** Whether a line names a host that is not the provider's. */
function namesAnotherHost(line: string): boolean {
  return hostsOf(line).some((host) => !isProviderHost(host))
}

/** The error types and codes of a provider's error body that refuse the quota or the login. */
const BODY_KINDS: Record<string, ProviderRefusal> = {
  usage_limit_reached: 'quota',
  insufficient_quota: 'quota',
  token_expired: 'unauthorized',
}

/**
 * The refusal a JSON line on stderr says: only a provider's error body, `{"error":{"type"|"code": <kind>}}` of a
 * known kind, so a JSON log line of something else (`{"msg":"GET https://registry.npmjs.org failed","status":401}`)
 * says nothing (#1074).
 */
function refusalOfBody(json: string): ProviderRefusal | undefined {
  let body: unknown
  try {
    body = JSON.parse(json)
  } catch {
    return undefined
  }
  const error = (body as { error?: unknown } | null)?.error
  if (typeof error !== 'object' || error === null) return undefined
  const { type, code } = error as { type?: unknown; code?: unknown }
  return [type, code]
    .filter((kind): kind is string => typeof kind === 'string')
    .map((kind) => (Object.hasOwn(BODY_KINDS, kind) ? BODY_KINDS[kind] : undefined))
    .find((refusal) => refusal !== undefined)
}

/** The refusal one stderr line says, when it is Codex's own error about its provider. */
function refusalOfStderrLine(line: string): ProviderRefusal | undefined {
  const match = CODEX_ERROR_LINE.exec(line)
  if (!match) return undefined
  const json = match[1]
  if (json !== undefined) return refusalOfBody(json)
  return namesAnotherHost(line) ? undefined : refusalOfMessage(line)
}

/**
 * A refusal of the login or the quota Codex printed only on stderr, line by line, when its stream had no error
 * event. Only those two: stderr says nothing reliable about a provider's 5xx, and the agent's words are on stdout.
 */
function stderrRefusal(stderr: string): ProviderRefusal | undefined {
  for (const raw of cleaned(stderr).split('\n')) {
    const refusal = refusalOfStderrLine(raw.trim())
    if (refusal === 'quota' || refusal === 'unauthorized') return refusal
  }
  return undefined
}

/** The exit code of a pass the sandbox cut at its time limit. */
const TIMED_OUT = 124

/**
 * The provider's refusal of a failed pass, read from Codex's own error event, from its stderr when the stream had
 * none and the pass was not cut at its limit (never the agent's words), or from a kill of its process.
 */
function codexRefusal(
  exitCode: number,
  error: string | undefined,
  stderr: string,
): ProviderRefusal | undefined {
  const refusal =
    error !== undefined
      ? refusalOfMessage(error.trim())
      : exitCode === TIMED_OUT
        ? undefined
        : stderrRefusal(stderr)
  return refusal ?? (exitCode === KILLED ? 'transient' : undefined)
}

/** What a Codex run's JSON event stream said: its thread, last message, whether a turn completed, and use. */
type CodexStream = {
  sessionId?: string
  summary: string
  completed: boolean
  failure?: string
  tokensIn?: number
  tokensOut?: number
  tokensCached?: number
  incomplete?: boolean
  model?: string | null
}

/** Folds one event of the stream into what the stream said so far. */
function foldCodexEvent(seen: CodexStream, event: CodexEvent): void {
  if (typeof event.model === 'string' && event.model)
    seen.model = combinedModel(seen.model, event.model)
  if (event.type === 'thread.started' && event.thread_id) seen.sessionId = event.thread_id
  if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
    seen.summary = event.item.text ?? seen.summary
  }
  if (event.type === 'turn.completed') {
    seen.completed = true
    // A thread has several turns; what it used is what each one reports, added up.
    const {
      input_tokens: input,
      cached_input_tokens: cached = 0,
      output_tokens: output,
    } = event.usage ?? {}
    if (!validCounts(input, cached, output)) seen.incomplete = true
    seen.tokensCached = sum(seen.tokensCached, event.usage?.cached_input_tokens)
    seen.tokensIn = sum(seen.tokensIn, input)
    seen.tokensOut = sum(seen.tokensOut, output)
  }
  if (event.type === 'turn.failed') seen.failure = event.error?.message ?? 'the turn failed'
  // A stream that fell back to another transport is reported as an error event but the turn goes on.
  if (
    event.type === 'error' &&
    event.message &&
    !/reconnecting|falling back/i.test(event.message)
  ) {
    seen.failure ??= event.message
  }
}

/** Reads the JSON lines Codex prints, skipping any line that is not one. */
function readCodexStream(stdout: string): CodexStream {
  const seen: CodexStream = { summary: '', completed: false }
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue
    let event: CodexEvent
    try {
      event = JSON.parse(line) as CodexEvent
    } catch {
      continue
    }
    foldCodexEvent(seen, event)
  }
  return seen
}

type CodexResult = HarnessResult & { incomplete?: boolean }

function combinedModel(a: HarnessResult['model'], b: HarnessResult['model']) {
  if (a === undefined) return b
  if (b === undefined || a === b) return a
  // Mixed passes have no single model to look up when the pass ends.
  if (a) codexPrice(a)
  if (b) codexPrice(b)
  return null
}

function priced({ incomplete, ...result }: CodexResult, configured?: string): HarnessResult {
  const model = result.model === undefined ? configured : result.model
  const { tokensIn, tokensOut, tokensCached = 0 } = result
  if (!model) return result
  if (incomplete || tokensIn === undefined || tokensOut === undefined) {
    codexPrice(model)
    return result
  }
  const costUsd = codexCost({ model, tokensIn, tokensCached, tokensOut })
  return costUsd === undefined ? result : { ...result, model, costUsd, costEstimated: true }
}

export function parseCodexResult(exitCode: number, stdout: string, stderr: string): CodexResult {
  const { sessionId, summary, completed, failure, tokensIn, tokensOut, ...usage } =
    readCodexStream(stdout)
  const ok = exitCode === 0 && completed && failure === undefined
  const text =
    failure ?? (ok ? '' : withExitCode(exitCode, (cleaned(stderr) || stdout).trim().slice(-1000)))
  const refusal = ok ? undefined : codexRefusal(exitCode, failure, stderr)
  return {
    ...(!ok && exitCode === TIMED_OUT ? { timedOut: true } : {}),
    ok,
    summary: (ok ? summary : `codex failed: ${text || `exit ${exitCode}`}`).slice(0, SUMMARY_MAX),
    ...(sessionId ? { sessionId } : {}),
    ...usage,
    ...tokenCounts(tokensIn, tokensOut),
    ...refusalFields(refusal, failure ?? text),
  }
}

/** The pass so far and the segment that followed: the last one decides, what they used is added up. */
function merged(
  before: CodexResult | undefined,
  last: CodexResult,
  sessionId: string,
): CodexResult {
  const { tokensIn, tokensOut, ...rest } = last
  return {
    ...rest,
    model: combinedModel(before?.model, last.model),
    incomplete: before?.incomplete || last.incomplete,
    tokensCached: sum(before?.tokensCached, last.tokensCached),
    ...(sessionId ? { sessionId } : {}),
    ...tokenCounts(sum(before?.tokensIn, tokensIn), sum(before?.tokensOut, tokensOut)),
  }
}

/** The thread id a `thread.started` line carries, the session a pass can be resumed from. */
function threadOf(line: string): string | undefined {
  if (!line.startsWith('{')) return undefined
  try {
    const event = JSON.parse(line) as CodexEvent
    return event.type === 'thread.started' ? event.thread_id : undefined
  } catch {
    return undefined
  }
}
