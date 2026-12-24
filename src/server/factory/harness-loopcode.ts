import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'

import { assertSafeName, type HarnessOptions } from './engine-models'
import {
  executeAgent,
  pinnedCli,
  KILLED,
  PROMPT_FILE,
  refusalFields,
  refusalOfStatus,
  SUMMARY_MAX,
  sum,
  tokenCounts,
  type CodingHarness,
  type HarnessInput,
  type HarnessResult,
} from './harness'
import { cleaned } from './harness-codex'
import type { EgressRule } from './sandbox'
import { loopcodeEvents } from './transcript'

/** Pinned so a new release cannot change what a run does. The package is `lpzcode`; its commands are `loopcode` and `lpzcode`. */
export const LOOPCODE_VERSION = '0.29.3'
const cli = pinnedCli('lpzcode', 'lpzcode', LOOPCODE_VERSION)

/** Where LoopCode keeps its sessions, under `$HOME` (`LOOPZERO_HOME`): one folder per working directory. */
export const LOOPCODE_SESSION_FOLDER = '.loopzero/projects'
const LOOPCODE = '$HOME/.local/bin/lpzcode'

/** LoopCode pays through OpenRouter: the firewall signs the calls to it, the sandbox holds a placeholder. */
const API_DOMAIN = 'openrouter.ai'

/**
 * The key the sandbox holds. LoopCode refuses a key that does not look like an OpenRouter key before it sends
 * anything, so the placeholder has the shape of one and nothing else: the firewall replaces the header it signs.
 */
export const PLACEHOLDER_KEY = `sk-or-v1-${'0'.repeat(64)}`

export type LoopcodeCredential = { kind: 'openrouter'; secret: string }

/** The OpenRouter key the factory already holds for its chat; LoopCode is not set up without it. */
export function loopcodeCredentialFromEnv(env: NodeJS.ProcessEnv): LoopcodeCredential {
  const secret = env.OPENROUTER_API_KEY
  if (!secret) throw new Error('OPENROUTER_API_KEY is not set (LoopCode runs on OpenRouter)')
  return { kind: 'openrouter', secret }
}

/** LoopCode's session ids are `exec-` and a UUID. One is put in a shell command, so anything else is refused. */
const SESSION_ID = /^exec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function assertLoopcodeSession(id: string): string {
  if (!SESSION_ID.test(id)) {
    throw new Error(`LoopCode session id must be exec-<UUID>, got ${JSON.stringify(id)}`)
  }
  return id
}

/**
 * What every LoopCode command gets in its environment: the provider declared, so a missing key fails closed
 * instead of falling back to another; the placeholder key; the checkout trusted, since the factory cloned it.
 */
function environment(sandboxMode: 'read-only' | 'workspace-write' | undefined): string {
  return [
    'LOOPCODE_PROVIDER=openrouter',
    `OPENROUTER_API_KEY=${PLACEHOLDER_KEY}`,
    'LOOPCODE_TRUST_ALL_DIRS=1',
    ...(sandboxMode ? [`LOOPCODE_SANDBOX_MODE=${sandboxMode}`] : []),
  ].join(' ')
}

/**
 * LoopCode headless, `lpzcode --json`, its prompt read from a file. Nobody is there to approve a tool call, so
 * approval is `never`; an ask turn runs with `LOOPCODE_SANDBOX_MODE=read-only`, which registers no write tool.
 */
export function loopcodeHarness(
  credential: LoopcodeCredential,
  options: HarnessOptions = {},
): CodingHarness {
  // Both are checked here because they end up in a command line, whatever put them there.
  const model = options.model ? ` -m ${assertSafeName(options.model, 'model')}` : ''
  const effort = options.effort ? ` --effort ${assertSafeName(options.effort, 'effort')}` : ''

  async function invoke(
    backend: SandboxBackend,
    input: HarnessInput,
    resume: string,
  ): Promise<HarnessResult> {
    if (input.readFilesOnly) {
      // Even read-only, LoopCode keeps a shell tool (`interactive_shell`), so it cannot be kept to reading files.
      throw new Error(
        "LoopCode cannot be started without a shell, so it cannot review a stranger's code",
      )
    }
    const mode = input.ask ? 'read-only' : 'workspace-write'
    await backend.uploadFile(PROMPT_FILE, input.prompt)
    const verified = await cli.verify(backend, input)
    const result = await executeAgent(
      backend,
      `cd ${shellEscapePosix(input.cwd)} && ${verified}${environment(mode)} ${LOOPCODE}${resume ? ` resume` : ''} --json -a never --skip-git-repo-check${model}${effort}${resume ? ` ${resume}` : ''} - < ${PROMPT_FILE}`,
      input,
      loopcodeEvents,
    )
    return parseLoopcodeResult(result.exitCode, result.stdout, result.stderr)
  }

  return {
    name: 'loopcode',
    sessionFolder: LOOPCODE_SESSION_FOLDER,
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),

    async egress(): Promise<EgressRule[]> {
      return [{ domain: API_DOMAIN, headers: { authorization: `Bearer ${credential.secret}` } }]
    },

    async prepare(backend) {
      await cli.prepare(backend)
    },

    run: (backend, input) => invoke(backend, input, ''),
    resume: async (backend, sessionId, input) =>
      invoke(backend, input, assertLoopcodeSession(sessionId)),
    interactive: (sessionId) =>
      `${environment(undefined)} ${LOOPCODE} resume${model}${effort} ${assertLoopcodeSession(sessionId)}`,
  }
}

type LoopcodeEvent = {
  type?: string
  thread_id?: string
  item?: { type?: string; text?: string }
  error?: { message?: string }
  message?: string
  usage?: { input_tokens?: number; output_tokens?: number }
}

/** What a LoopCode run's JSON lines said: its session, its last message, whether the turn completed, and use. */
type LoopcodeStream = {
  sessionId?: string
  summary: string
  completed: boolean
  failure?: string
  tokensIn?: number
  tokensOut?: number
}

function fold(seen: LoopcodeStream, event: LoopcodeEvent): void {
  if (event.type === 'thread.started' && event.thread_id) seen.sessionId = event.thread_id
  if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
    seen.summary = event.item.text ?? seen.summary
  }
  if (event.type === 'turn.completed') {
    seen.completed = true
    seen.tokensIn = sum(seen.tokensIn, event.usage?.input_tokens)
    seen.tokensOut = sum(seen.tokensOut, event.usage?.output_tokens)
  }
  if (event.type === 'turn.failed') seen.failure = event.error?.message ?? 'the turn failed'
  if (event.type === 'error' && event.message) seen.failure ??= event.message
}

function readStream(stdout: string): LoopcodeStream {
  const seen: LoopcodeStream = { summary: '', completed: false }
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue
    try {
      fold(seen, JSON.parse(line) as LoopcodeEvent)
    } catch {
      // A line that is not JSON is progress, not an event.
    }
  }
  return seen
}

/** The exit code of a pass the sandbox cut at its time limit. */
const TIMED_OUT = 124

/**
 * The status LoopCode quotes in its own failure (`openrouter API error: auth_failed (HTTP 401): ...`). Only the
 * `turn.failed` event is read, never the agent's words.
 */
const PROVIDER_STATUS = /\bAPI error: [\w-]+ \(HTTP (\d{3})\)/

/**
 * Reads the JSON lines `lpzcode --json` prints, which follow Codex's event names: the session for `resume`,
 * the last thing the agent said as the summary, and a failure with the provider's refusal it quotes.
 */
export function parseLoopcodeResult(
  exitCode: number,
  stdout: string,
  stderr: string,
): HarnessResult {
  const { sessionId, summary, completed, failure, tokensIn, tokensOut } = readStream(stdout)
  const ok = exitCode === 0 && completed && failure === undefined
  const fallback = `${(cleaned(stderr) || stdout).trim().slice(-1000)} (exit ${exitCode})`.trim()
  const text = failure ?? (ok ? '' : fallback)
  const status = failure === undefined ? undefined : PROVIDER_STATUS.exec(failure)?.[1]
  const refusal = ok
    ? undefined
    : (refusalOfStatus(status === undefined ? undefined : Number(status)) ??
      (exitCode === KILLED ? 'transient' : undefined))
  return {
    ...(!ok && exitCode === TIMED_OUT ? { timedOut: true } : {}),
    ok,
    summary: (ok ? summary : `loopcode failed: ${text}`).slice(0, SUMMARY_MAX),
    ...(sessionId ? { sessionId } : {}),
    ...tokenCounts(tokensIn, tokensOut),
    ...refusalFields(refusal, text),
  }
}
