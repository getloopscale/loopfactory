import { randomUUID } from 'node:crypto'
import type { AnswerReply } from '../db/schema'
import { issueRef } from './item-ref'
import { personaPreamble, type PersonaRole } from '../agents/prompts/personas'
import { knowledgeRules, LEARNED_RULE } from '../knowledge/prompt'
import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'

import { streams, type EgressRule, type ExecuteResult } from './sandbox'
import type { CodingRole } from './agent-plugin'
import type { CheckSpec } from './evidence'
import type { AgentEvent } from './transcript'
import type { ToolGuardCounts } from '../agents/hooks/tool-guard'

/** What the builder may not touch. The review prompt reads the same list, so the two cannot drift apart. */
export const FORBIDDEN_PATHS = ['.github/']

/** Is the file under a path the builder may not touch? */
export function isForbiddenPath(file: string): boolean {
  const clean = file.replace(/^(\.\/)+/, '')
  return FORBIDDEN_PATHS.some((p) => clean.startsWith(p))
}

/** The builder's rule for those paths. */
export function forbiddenPathsRule(): string {
  return FORBIDDEN_PATHS.map((p) => `- Do not edit anything under ${p}.`).join('\n')
}

export type HarnessInput = {
  prompt: string
  /** Directory of the checked-out repository inside the sandbox. */
  cwd: string
  timeoutMs: number
  /** Called with each step of the agent while it works, when the sandbox can stream its output. */
  onEvent?: (event: AgentEvent) => void
  /** The role this pass plays: its persona's plugin is loaded when the agent supports one. */
  role?: CodingRole
  skills?: import('../../shared/skills').SkillBundle[]
  /** Called at dispatch, once the harness has installed the entire selection. */
  onSkillsInstalled?: () => void
  /** A conversation turn that may only read: the agent runs in its CLI's read-only mode and the factory pushes nothing. */
  ask?: boolean
  /**
   * The agent reads files and runs nothing: no shell, no edit tool. Set for a pass over a stranger's code
   * where the agent's credential is. A harness that cannot enforce it throws; none may ignore it.
   */
  readFilesOnly?: boolean
  /** With `readFilesOnly`: directories outside `cwd` the agent may read (absolute, plain paths). */
  readDirs?: string[]
  /**
   * When given and the run is watched, the harness hands over the means to write to the pass while it works
   * (see `ActivePass`). A harness that cannot simply never attaches.
   */
  live?: { attach(pass: ActivePass): void }
}

/**
 * A pass that is running and can be written to. `send` answers `delivered` when the agent has the message, and
 * `ended` when the pass is already over (nothing was written, the message is still the caller's). It never
 * starts a second writer on the session: Claude Code reads the message from its input, and Codex is stopped
 * and resumed.
 */
export type ActivePass = {
  /** Delivering stops the step that is running (Codex), so the composer says so before sending. */
  readonly interrupts: boolean
  send(text: string): Promise<'delivered' | 'ended'>
  /**
   * Stops the agent's process and leaves the sandbox and its files as they are. The pass then returns what it
   * has, with the session id it saw, and is not restarted. A harness that cannot do it leaves this out.
   */
  cancel?(): Promise<void>
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

/** The sum of the counts that are numbers, or undefined when none is. */
export function sum(...parts: unknown[]): number | undefined {
  const given = parts.filter(count)
  return given.length === 0 ? undefined : given.reduce((a, b) => a + b, 0)
}

/** The token fields of a result, only for the counts the agent gave. */
export function tokenCounts(tokensIn: unknown, tokensOut: unknown): Partial<HarnessResult> {
  return {
    ...(count(tokensIn) ? { tokensIn } : {}),
    ...(count(tokensOut) ? { tokensOut } : {}),
  }
}

/** The cache fields of a result, only for the counts the agent gave (#1897). */
export function cacheCounts(read: unknown, creation: unknown): Partial<HarnessResult> {
  return {
    ...(count(read) ? { cacheReadTokens: read } : {}),
    ...(count(creation) ? { cacheCreationTokens: creation } : {}),
  }
}

/**
 * One model's share of a pass, as the agent measured it (#2017). `tokensIn` counts everything the model read, cached
 * or not, like `HarnessResult.tokensIn`; the cache counts are the cached part of it, when the agent said.
 */
export type ModelUsage = {
  model: string
  costUsd: number
  tokensIn?: number
  tokensOut?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
}

/**
 * The model that took most of the measured cost; on a tie, the first of their names in order, so the same breakdown
 * always names the same model. Undefined for an empty breakdown.
 */
export function primaryModel(usage: readonly ModelUsage[]): string | undefined {
  let best: ModelUsage | undefined
  for (const entry of usage) {
    if (
      !best ||
      entry.costUsd > best.costUsd ||
      (entry.costUsd === best.costUsd && entry.model < best.model)
    )
      best = entry
  }
  return best?.model
}

/** Whether a breakdown's costs add up to the pass's cost, within what floating point loses on the way. */
export function costsAgree(usage: readonly ModelUsage[], costUsd: number | undefined): boolean {
  if (costUsd === undefined) return false
  const total = usage.reduce((a, entry) => a + entry.costUsd, 0)
  return Math.abs(total - costUsd) <= 1e-6 + 1e-6 * Math.abs(costUsd)
}

/** The agent stopped because its account's quota ran out: a wait, not a flaw in the work. */
export type QuotaStop = { message: string; resetsAt?: string }

export type HarnessResult = {
  ok: boolean
  summary: string
  /**
   * The agent's whole last answer, only when it is longer than `summary` keeps (`SUMMARY_MAX`), up to `ANSWER_MAX`.
   * For a reader that parses all of it, such as a change plan (`answerOf`); never stored or shown as it is.
   */
  answer?: string
  costUsd?: number
  costEstimated?: boolean
  /**
   * The model the agent reports it ran. Absent when it says nothing. When it says several, the one that took most of
   * the measured cost (`modelUsage`), or null when their costs were not all measured, so none is the pass's.
   */
  model?: string | null
  /**
   * What each model the agent reports took, when it measured every one (#2017). Absent when it names none or any of
   * them without a cost; a model is never listed that the agent did not name.
   */
  modelUsage?: ModelUsage[]
  /** Tokens the agent says it read and wrote, when it says. */
  tokensIn?: number
  tokensOut?: number
  /**
   * The part of `tokensIn` read from the prompt cache and written to it, when the agent says (#1897). `tokensIn`
   * still counts everything read; the uncached input is what is left of it.
   */
  cacheReadTokens?: number
  cacheCreationTokens?: number
  /** What `resume` needs to continue this conversation. */
  sessionId?: string
  quota?: QuotaStop
  /** The provider refused the agent's login (a 401): renewing it and running again may fix that. */
  unauthorized?: boolean
  /**
   * The provider failed the pass for a reason of its own (a 5xx, an overload, a dropped stream, the process killed
   * for memory): running it again may work. Read from the harness's own error status, never from the agent's words.
   */
  transient?: boolean
  /** The pass was cut at its time limit: what it wrote in the checkout is still there. */
  timedOut?: boolean
  /**
   * What the trust layer's inline guard did to the pass's tool calls (#1957), for a harness whose calls it guards.
   * Absent when the guard was off.
   */
  toolGuard?: ToolGuardCounts
}

/** Why the provider, not the work, ended a pass: the one reading of `quota`, `unauthorized` and `transient`. */
export type ProviderRefusal = 'quota' | 'unauthorized' | 'transient'

/** The provider's refusal a result reports, the one field `Run` and an evaluation case both read. */
export function providerRefusal(result: HarnessResult): ProviderRefusal | undefined {
  if (result.quota) return 'quota'
  if (result.unauthorized === true) return 'unauthorized'
  if (result.transient === true) return 'transient'
  return undefined
}

/** The refusal an API status means: 429 and 402 are the account's limit, 401 the login, a 5xx the provider's own. */
export function refusalOfStatus(status: number | undefined): ProviderRefusal | undefined {
  if (status === 429 || status === 402) return 'quota'
  if (status === 401) return 'unauthorized'
  if (status !== undefined && status >= 500 && status <= 599) return 'transient'
  return undefined
}

/** The exit code of a process the sandbox killed, almost always for memory. */
export const KILLED = 137

/**
 * The fields of a result for the refusal a harness read from its own output, `text` being the provider's error
 * message, which only gives the quota stop its words and its reset.
 */
export function refusalFields(
  refusal: ProviderRefusal | undefined,
  text: string,
): Partial<HarnessResult> {
  if (refusal === 'quota') return { quota: quotaStop(text) }
  if (refusal === 'unauthorized') return { unauthorized: true }
  if (refusal === 'transient') return { transient: true }
  return {}
}

/**
 * An external coding agent, run inside a sandbox. A new agent is one file that implements this: the
 * orchestrator never names a specific one.
 */
export interface CodingHarness {
  readonly name: string
  /** The model and effort this agent was told to use; absent when it runs on its own default. */
  readonly model?: string
  readonly effort?: string
  /**
   * The firewall rules that sign this agent's calls. The secret lives here, on the factory host,
   * and the sandbox only ever gets a placeholder, so this is the one place a credential is read.
   */
  egress(): Promise<EgressRule[]>
  /**
   * Whether the trust layer's inline guard checks this agent's tool calls (#1957). Absent or false while the trust
   * layer is on is an agent that runs unguarded, which the run records on its stage.
   */
  readonly toolGuarded?: boolean
  /**
   * Where the agent's CLI keeps its sessions, relative to `$HOME`, and nothing else: never the login. Only this
   * folder is archived. A session is found again only from the same working directory it was recorded in.
   */
  readonly sessionFolder?: string
  /** Installs and configures the agent in a fresh sandbox, when it is not already there. */
  prepare?(backend: SandboxBackend): Promise<void>
  /**
   * Renews the login the provider refused, `installed` being the credential the sandbox's firewall signs with,
   * and puts the new one in the sandbox. Answers the rules the firewall must now have.
   */
  reauthorize?(backend: SandboxBackend, installed: string): Promise<EgressRule[]>
  /** Records that the provider refused `installed` again after a renewal, so the panel can say so. */
  markRefused?(installed: string): Promise<void>
  run(backend: SandboxBackend, input: HarnessInput): Promise<HarnessResult>
  /** Continues a conversation `run` started, in the same sandbox or one restored from a snapshot. */
  resume?(backend: SandboxBackend, sessionId: string, input: HarnessInput): Promise<HarnessResult>
  /**
   * The command that starts this agent's own CLI, interactive, on a session `run` left, for a terminal under a
   * pseudo-terminal. The working directory is the terminal's, not the command's. The id is checked
   * (`assertSessionId`) before it is put in the command.
   */
  interactive?(sessionId: string): string
  /**
   * The hosts this agent's interactive CLI needs beyond `egress`, only for a terminal: never a headless pass. A rule
   * here carries no credential unless the CLI's start needs one.
   */
  interactiveEgress?(): EgressRule[]
}

// Keep the provider's Node installation on PATH, never a user-installed
// replacement for npm or for the interpreter in a launcher's shebang.
const systemPath = `PATH=$(/usr/bin/awk 'BEGIN {
  n=split(ENVIRON["PATH"], dirs, ":")
  for(i=1;i<=n;i++) if(substr(dirs[i],1,1)=="/" && index(dirs[i],ENVIRON["HOME"] "/")!=1) {
    printf "%s%s", sep, dirs[i]; sep=":"
  }
}') && test -n "$PATH" && export PATH`

/**
 * A skill hook runs as the sandbox user. Keep the fingerprint of the clean npm
 * installation outside that user's disk, including the package behind the bin
 * link. A new backend (including a restored disk) must establish its own pin.
 * All three arguments are harness constants.
 */
export function pinnedCli(bin: string, pkg: string, version: string) {
  const pins = new WeakMap<SandboxBackend, string>()
  const modules = 'lib/node_modules'
  const parents = ['.', 'bin', 'lib', modules]
  if (pkg.startsWith('@')) parents.push(modules + '/' + pkg.split('/')[0])
  const guard = parents
    .map((p) => 'test ! -L "$HOME/.local' + (p === '.' ? '' : '/' + p) + '"')
    .join(' && ')
  const files = `bin/${bin} ${modules}/${pkg}`
  const measure = `${guard} && cd "$HOME/.local" && /bin/bash -o pipefail -c '/usr/bin/tar --sort=name -cf - ${files} | /usr/bin/sha256sum'`
  const fingerprint = async (backend: SandboxBackend) => {
    const result = await backend.execute(measure)
    if (result.exitCode !== 0) throw new Error(`${bin} installation changed or cannot be verified`)
    return result.stdout.trim()
  }

  async function prepare(backend: SandboxBackend) {
    pins.delete(backend)
    // Do not let a restored npm configuration, cache or existing package supply
    // the executable, even for the version probe. Propagate npm's own exit code.
    const install = await backend.execute(
      [
        guard,
        systemPath,
        'prefix="$HOME/.local"',
        `/bin/rm -rf -- "$prefix/bin/${bin}" "$prefix/${modules}/${pkg}"`,
        'clean=$(/usr/bin/mktemp -d)',
        `trap '/bin/rm -rf -- "$clean"' EXIT`,
        'cd "$clean"',
        `HOME="$clean" npm i -g --prefix "$prefix" --cache "$clean/cache" --userconfig /dev/null ${pkg}@${version} 2>&1`,
      ].join(' && '),
      { timeoutMs: 180_000 },
    )
    if (install.exitCode !== 0) {
      throw new Error(
        `${bin} did not install: ${(install.stdout || install.stderr).trim().slice(-300)}`,
      )
    }
    const check = await backend.execute(`${systemPath} && $HOME/.local/bin/${bin} --version`)
    if (check.exitCode !== 0) {
      throw new Error(
        `${bin} did not install: ${(install.stdout || check.stderr).trim().slice(-300)}`,
      )
    }
    const pin = await fingerprint(backend)
    // Only a complete digest permits reuse. Without one the next managed
    // launch must install again, just as on a new backend.
    if (/^[a-f0-9]{64}  -$/.test(pin)) pins.set(backend, pin)
  }

  async function verify(backend: SandboxBackend, input: HarnessInput) {
    if (!pins.has(backend) && input.skills) await prepare(backend)
    const expected = pins.get(backend)
    if (!expected) {
      if (input.skills) throw new Error(`${bin} installation cannot be verified`)
      return ''
    }
    if ((await fingerprint(backend)) !== expected) throw new Error(`${bin} installation changed`)
    // Do not rely on a previous backend call across dispatch (including inbox setup).
    return `actual=$(${measure}) && test "$actual" = '${expected}' && `
  }
  return { prepare, verify }
}

/** Whether a run can be watched: someone listens, and the sandbox hands output over as it comes. */
export const watched = (backend: SandboxBackend, input: HarnessInput): boolean =>
  input.onEvent !== undefined && streams(backend)

// Spawn the CLI directly. The shell can finish every setup step and still fail
// to exec (missing interpreter, argument limits, permissions). Only the spawn
// event confirms dispatch. Pipe stdout afterwards to keep the marker first.
const dispatchMarker = 'factory-agent-started'
const dispatch = shellEscapePosix(`
const [receipt, file, ...args] = process.argv.slice(1)
const child = require('node:child_process').spawn(file, args, {stdio:['inherit','pipe','inherit']})
child.once('error', error => {
  console.error(error.message)
  process.exitCode = error.code === 'ENOENT' ? 127 : 126
})
child.once('spawn', () => {
  if (receipt !== '-') {
    try { require('node:fs').mkdirSync(receipt) }
    catch (error) { console.error('Cannot save dispatch receipt:', error.code) }
  }
  console.log('${dispatchMarker}')
  child.stdout.pipe(process.stdout)
  child.once('close', (code, signal) => {
    process.exitCode = code ?? 128 + require('node:os').constants.signals[signal]
  })
})
`)

/**
 * Runs the agent's command. When the run is watched, each line of output goes through `read` and the
 * events it finds go to `onEvent` while the agent works. Keep shell setup, pipes and environment
 * assignments in `setup` so the first word of `launch` is always the executable itself.
 */
export async function executeAgent(
  backend: SandboxBackend,
  setup: string,
  launch: string,
  input: HarnessInput,
  read: (line: string) => AgentEvent[],
  fromFile = true,
): Promise<ExecuteResult> {
  const { onEvent, timeoutMs, onSkillsInstalled } = input
  const streaming = streams(backend) && (onEvent !== undefined || onSkillsInstalled !== undefined)
  const marker = dispatchMarker
  // A non-streaming transport may throw without returning any output. Leave
  // evidence only for this command, consumed below even on a failed launch.
  const receipt =
    onSkillsInstalled && !streaming ? '/tmp/factory-dispatch-' + randomUUID() : undefined
  const redirect = fromFile ? ` < ${PROMPT_FILE}` : ''
  const command =
    (input.skills ? systemPath + ' && ' : '') +
    setup +
    (onSkillsInstalled ? `node -e ${dispatch} -- ${receipt ?? '-'} ` : '') +
    launch +
    redirect
  let confirmed = false
  const confirm = () => {
    if (!confirmed) onSkillsInstalled?.()
    confirmed = true
  }
  try {
    const result = streaming
      ? await backend.executeStreaming(command, {
          timeoutMs,
          onStdoutLine: (line) => {
            if (onSkillsInstalled && line === marker) confirm()
            else if (onEvent) read(line).forEach(onEvent)
          },
        })
      : await backend.execute(command, { timeoutMs })
    if (onSkillsInstalled && result.stdout.startsWith(marker + '\n')) {
      confirm()
      return { ...result, stdout: result.stdout.slice(marker.length + 1) }
    }
    return result
  } finally {
    if (receipt) {
      // Losing the entire sandbox leaves no confirmation. Preserve the
      // original command error rather than replacing it with a cleanup error.
      const probe = await backend
        .execute(`/bin/rmdir ${receipt} && echo ${marker}`)
        .catch(() => undefined)
      if (probe?.exitCode === 0 && probe.stdout.trim() === marker) confirm()
    }
  }
}

const RESETS = /(?:try again at|resets?(?: at)?)\s+([^.|\n]{3,40})/i

/**
 * The words and the reset of a quota stop the harness already read from its error status. The text never decides
 * that it is one: a failed pass that says "context limit reached" is a failure of the work (#1045).
 */
export function quotaStop(text: string): QuotaStop {
  const resetsAt = RESETS.exec(text)?.[1]?.trim()
  return { message: text.trim().slice(0, 300), ...(resetsAt ? { resetsAt } : {}) }
}

/** Session ids are UUIDs. One is put in a shell command, so anything else is refused. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function assertSessionId(id: string): string {
  if (!SESSION_ID.test(id)) throw new Error(`session id must be a UUID, got ${JSON.stringify(id)}`)
  return id
}

/**
 * The longest answer a harness keeps. A reviewer's verdict is the last thing it writes, so this
 * is generous; what is stored or shown is cut shorter by whoever uses it.
 */
export const SUMMARY_MAX = 20_000

/**
 * The longest answer a parser reads whole. A change plan of 30 criteria and 200 files is longer than `SUMMARY_MAX`,
 * and a plan cut in the middle cannot be read at all.
 */
export const ANSWER_MAX = 200_000

/** The summary of an answer, and the whole answer too when the summary cuts it. */
export function answerFields(text: string): Pick<HarnessResult, 'summary' | 'answer'> {
  const summary = text.slice(0, SUMMARY_MAX)
  return text.length > SUMMARY_MAX ? { summary, answer: text.slice(0, ANSWER_MAX) } : { summary }
}

/** What a parser that needs the whole answer reads: the answer when the summary cut it, else the summary. */
export function answerOf(result: Pick<HarnessResult, 'summary' | 'answer'>): string {
  return result.answer ?? result.summary
}

export const PROMPT_FILE = '/tmp/factory-prompt.md'

/**
 * The commands the factory runs on the agent's commit, as a rule of the prompt, or nothing when there are none.
 * An agent that knows only "run the project's tests" fixes a test and leaves the lint red.
 */
export function checksRule(checks: CheckSpec[] | undefined): string {
  if (!checks?.length) return ''
  return `- The factory runs these checks on your commit after your pass, and sends the work back when one fails:\n${checks
    .map((c) => `  - \`${c.command}\``)
    .join(
      '\n',
    )}\n  Do not run them yourself: they are slow and your pass has a time limit. Run only the tests of the files you touched.\n  One exception: when your work changes what a generated, committed file is made from (a check such as \`generated-docs\` compares them), run the generator, and the build it needs, and commit the result.\n`
}

/** What the builder is told when the install the factory ran before its pass failed: what it cannot run. */
export function installFailureRule(
  failed: { command: string; output: string; timedOut: boolean } | undefined,
): string {
  if (!failed) return ''
  const tail = failed.output.trim().split('\n').slice(-20).join('\n')
  return `- The factory ran \`${failed.command}\` before your pass to install the project, and it ${failed.timedOut ? 'ran out of time' : 'failed'}. Dependencies may be missing, so tests, the typecheck and the linter may not run here. Its last lines:\n\`\`\`\n${tail}\n\`\`\`\n`
}

export const OWNER_CHANGE_RULE =
  "The owner's request takes precedence and supersedes conflicting requirements in the original issue and earlier plan. Keep all unaffected requirements, repository rules and verification checks in force."

export type FeedbackSource = 'person' | 'checks' | 'coordinator'

export function buildPrompt(
  input: {
    repo: string
    issueNumber: number
    title: string
    body: string
    branch: string
    /** The note that sent this task back for changes. */
    feedback?: string
    /** A person by default. Only a person can revise the requirements. */
    feedbackFrom?: FeedbackSource
    /** Only an explicit owner request can revise the task requirements. */
    ownerChange?: boolean
    /** True when the branch the feedback was about is gone: the work starts from the integration branch. */
    startsOver?: boolean
    /** False when nobody is there to answer: the agent decides, and says what it assumed. */
    askQuestions?: boolean
    /** Where the knowledge base is in the sandbox, when the factory delivered one. */
    knowledgeDir?: string
    /** What the owner answered before any run started, when the scheduler found the issue not ready. */
    clarifications?: Clarification[]
    /** What the factory runs on the commit. */
    checks?: CheckSpec[]
    /** The install the factory ran before the pass, when it failed. */
    installFailed?: Parameters<typeof installFailureRule>[0]
  },
  role: PersonaRole = 'builder',
): string {
  return `${personaPreamble(role)}
You are working on the repository ${input.repo}, on the branch ${input.branch}.

Implement this issue.

# ${input.title} (${issueRef(input.issueNumber)})

${input.body || '(the issue has no description)'}
${clarificationsOf(input.clarifications)}
Rules:
- Read AGENTS.md first and follow it.
- Add or update tests for the behavior you change, and run the tests that cover it until they pass.
- Keep the change small and limited to what the issue asks.
- Do not run git commit, git push or any other git command that writes. The factory commits and pushes.
${forbiddenPathsRule()}
- No answer can grant an exception to these path restrictions. Finish the permitted work where possible and name the changes you must leave to a person.
${checksRule(input.checks)}${installFailureRule(input.installFailed)}${
    input.askQuestions === false
      ? '- Nobody is there to answer a question, so do not ask one. When a decision is missing, choose the most reasonable option, say in your final message what you assumed, and go on.'
      : '- If you cannot go on without a decision only a person can make, do not guess. Leave the repository as it is and end your final message with a line that starts with `QUESTION:`. Only the text after that marker reaches the reader. In that text, state the relevant rule or fact in plain language, ask one specific question and explain the options and what each answer will change. If scope needs a decision, ask whether to proceed without those changes.'
  }
${input.knowledgeDir ? `${LEARNED_RULE}\n` : ''}- Finish with a short summary of what you changed.
${input.knowledgeDir ? `\n${knowledgeRules(input.knowledgeDir)}\n` : ''}${
    input.feedback
      ? `\n${sentBackBy(input)}\n\n${input.feedback}\n\n${input.ownerChange && (input.feedbackFrom ?? 'person') === 'person' ? OWNER_CHANGE_RULE + '\n\n' : ''}${input.startsOver ? 'The branch of that run no longer exists, so none of its work is here. Start from what the repository holds now.' : 'The branch already holds your earlier work. Build on it.'}\n`
      : ''
  }`
}

/** The builder reads the combined answer. Security needs the attribution of each reply. */
export type Clarification = {
  question: string
  answer: string
  by: string
  replies?: AnswerReply[] | null
}

/** The owner's answers to the readiness questions, as part of the issue: they settle what it left open. */
function clarificationsOf(clarifications: Clarification[] | undefined): string {
  if (!clarifications?.length) return ''
  const each = clarifications.map(
    (c) => `Question: ${c.question}\n\nAnswer, from ${c.by}: ${c.answer}`,
  )
  return `\nBefore any work started, the factory asked about this issue, and the answers are part of it:\n\n${each.join('\n\n')}\n`
}

/** The line that says who sent the work back, above what they said. */
function sentBackBy(input: { feedbackFrom?: FeedbackSource; startsOver?: boolean }): string {
  if (input.feedbackFrom === 'coordinator') return 'The coordinator sent this review feedback:'
  if (input.feedbackFrom === 'checks')
    return input.startsOver
      ? "The repository's required checks failed on what an earlier run of this issue delivered:"
      : "The repository's required checks failed on your earlier pull request:"
  return input.startsOver
    ? 'A person read what an earlier run of this issue ended with and asked for these changes:'
    : 'A person reviewed your earlier pull request and asked for these changes:'
}
