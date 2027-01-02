import { createHash } from 'node:crypto'

import { primaryModel, type ModelUsage } from '../factory/harness'
import { redactSecrets } from '../factory/transcript'

/**
 * Turns one finished agent pass into an OTLP JSON payload (`POST /v1/traces`). It reads nothing: the pass, its
 * task and its stored steps (already redacted and cut by `factory/transcript.ts`) come in, the payload goes out.
 * Ids come from the pass id and each step's `seq`, so exporting a pass twice sends the same ids.
 */

export type PassRun = {
  id: number
  role: string
  harness: string
  model: string | null
  effort: string | null
  tokensIn: number | null
  tokensOut: number | null
  /**
   * The part of `tokensIn` read from and written to the prompt cache, when the pass's harness reported it (#1897).
   * Absent or null when unknown: the root span then sends `tokensIn` as the input, as it always did.
   */
  cacheReadTokens?: number | null
  cacheCreationTokens?: number | null
  /**
   * What each model the pass ran took, as the agent measured it (#2017). With two or more, each goes as a span of its
   * own (`modelSpans`); absent or null for a pass that did not measure it, which is exported as it always was.
   */
  modelUsage?: ModelUsage[] | null
  attempt: number
  costUsd: number | null
  durationMs: number
  ok: boolean
  at: Date
  /** The revision of the role's prompt (`trace/prompt-revision.ts`); absent when it was not read. */
  promptRevision?: number | null
  /** The configuration the pass ran under (`agentVersionOf`), stored with it; null for a pass recorded before #1886. */
  agentVersion?: string | null
}

/** `issueTitle` is the task's stored issue title; the pass's prompt and the issue body are not kept. */
export type PassTask = { id: number; repository: string; issueNumber: number; issueTitle?: string }

export type PassEvent = {
  seq: number
  kind: 'message' | 'tool_use' | 'tool_result' | 'cost' | 'error' | 'enforcement'
  tool: string | null
  content: string
  at: Date
}

/** A number sent as an OTLP double even when it is whole, so a reader that wants a number never gets a string. */
export type Double = { double: number }
type Value = string | number | boolean | Double
export type Attributes = Record<string, Value | null | undefined>

export const double = (value: number | null): Double | null =>
  value === null ? null : { double: value }

/** The attribute Looptrace groups traces into sessions by (assumed: its source was not reachable). */
export const SESSION_ATTRIBUTE = 'session.id'

export const sessionOf = (taskId: number) => `task:${taskId}`

const hex = (seed: string, bytes: number) =>
  createHash('sha256')
    .update(seed)
    .digest('hex')
    .slice(0, bytes * 2)

export const traceIdOf = (runId: number) => hex(`loopfactory:trace:${runId}`, 16)
export const spanIdOf = (runId: number, seq: number | 'root') =>
  hex(`loopfactory:span:${runId}:${seq}`, 8)
/** The span of one model of a pass (#2017): keyed by its name, so never a step's or the root's, and the same on a resend. */
export const modelSpanIdOf = (runId: number, model: string) =>
  hex(`loopfactory:span:${runId}:model:${model}`, 8)

/**
 * The attributes Looptrace reads the text of a span from (`input.value`, `output.value`) and the kind of
 * operation from (`gen_ai.operation.name`). Every text goes through `redactSecrets`, even though the stored
 * steps were redacted when they were written.
 */
export const INPUT_ATTRIBUTE = 'input.value'
export const OUTPUT_ATTRIBUTE = 'output.value'
export const OPERATION_ATTRIBUTE = 'gen_ai.operation.name'

/** The name of a pass's root span: what LoopTrace filters a role's passes by (#1744). */
export const passSpanName = (role: string) => `${role} pass`
/**
 * The attributes LoopTrace builds its Agents catalog from (#1886): the agent is the pass's role, its version the
 * configuration the pass ran under.
 */
export const AGENT_NAME_ATTRIBUTE = 'agent.name'
export const AGENT_VERSION_ATTRIBUTE = 'agent.version'

/**
 * The configuration a pass ran under, as one version: the repository's overlay revision (`none` without one) and,
 * for the factory's own repository, the commit of the build that holds the agents' configuration (`unknown` when the
 * build names none). The same configuration gives the same version; a new overlay revision or commit, a new one.
 */
export function agentVersionOf(configuration: {
  overlayRevision: number | null
  /** Given only for the factory's own repository; null when the build's commit is unknown. */
  configurationCommit?: string | null
}): string {
  const overlay = `overlay-${configuration.overlayRevision ?? 'none'}`
  if (configuration.configurationCommit === undefined) return overlay
  return `${overlay}+config-${configuration.configurationCommit?.slice(0, 12) ?? 'unknown'}`
}

/** The cost the pass measured, in USD, which LoopTrace takes over its price table (loop-trace#75). */
export const COST_ATTRIBUTE = 'gen_ai.usage.cost'
/** What LoopTrace's prompt usage groups passes by: the role's name and an integer revision of its prompt (#1895). */
export const PROMPT_ID_ATTRIBUTE = 'prompt.id'
export const PROMPT_REVISION_ATTRIBUTE = 'prompt.revision'

/** The keys LoopTrace reads the cached share of a pass's input from. */
export const CACHE_READ_ATTRIBUTE = 'gen_ai.usage.cache_read_input_tokens'
export const CACHE_CREATION_ATTRIBUTE = 'gen_ai.usage.cache_creation_input_tokens'

/**
 * The input a pass read, with the cache apart: `input` is what was not cached, and the three add up to `tokensIn`.
 * With no cache count known, the input is `tokensIn` as it is.
 */
export function inputCounts(run: {
  tokensIn?: number | null
  cacheReadTokens?: number | null
  cacheCreationTokens?: number | null
}): {
  input: number | null
  cacheRead: number | null
  cacheCreation: number | null
} {
  const tokensIn = run.tokensIn ?? null
  const cacheRead = run.cacheReadTokens ?? null
  const cacheCreation = run.cacheCreationTokens ?? null
  if (tokensIn === null || (cacheRead === null && cacheCreation === null))
    return { input: tokensIn, cacheRead, cacheCreation }
  const input = Math.max(0, tokensIn - (cacheRead ?? 0) - (cacheCreation ?? 0))
  return { input, cacheRead, cacheCreation }
}

/** The names the root of a pass with several models gives the models besides its own (#2017). */
export const OTHER_MODELS_ATTRIBUTE = 'factory.other_models'

/**
 * The breakdown a pass is exported with, models by name: only with two or more models, each with a name and a measured
 * cost, and no name twice. Anything else is not split, so the pass goes out as one model or none, as before #2017.
 */
export function splitModels(run: Pick<PassRun, 'modelUsage'>): ModelUsage[] | undefined {
  const usage = run.modelUsage
  if (!Array.isArray(usage) || usage.length < 2) return undefined
  const valid = usage.every(
    (e) =>
      typeof e?.model === 'string' &&
      e.model.trim() !== '' &&
      typeof e.costUsd === 'number' &&
      Number.isFinite(e.costUsd) &&
      e.costUsd >= 0,
  )
  if (!valid || new Set(usage.map((e) => e.model)).size !== usage.length) return undefined
  return [...usage].sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
}

const text = (value: string | null | undefined) =>
  value === null || value === undefined ? null : redactSecrets(value)

const nano = (at: number) => String(BigInt(Math.trunc(at)) * 1_000_000n)

export function attributes(values: Attributes) {
  return Object.entries(values).flatMap(([key, value]) => {
    if (value === null || value === undefined) return []
    const wrapped =
      typeof value === 'object'
        ? { doubleValue: value.double }
        : typeof value === 'string'
          ? { stringValue: value }
          : typeof value === 'boolean'
            ? { boolValue: value }
            : Number.isInteger(value)
              ? { intValue: String(value) }
              : { doubleValue: value }
    return [{ key, value: wrapped }]
  })
}

type Span = {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: 1
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: ReturnType<typeof attributes>
  status: { code: 1 | 2; message?: string }
}

type Step = { first: PassEvent; second?: PassEvent }

/**
 * A `tool_use` and its result are one step: the next unanswered `tool_result` or `error` of the same tool, or, for a
 * result stored with no tool (Claude's and older Codex results), the oldest unanswered call. A failed result is an
 * `error`, so the call's span carries the failure (#1889). An error with no call open, and the other kinds, stand alone.
 */
function steps(events: PassEvent[]): Step[] {
  const out: Step[] = []
  const open: Step[] = []
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.kind === 'cost') continue
    if (event.kind === 'tool_use') {
      const step = { first: event }
      open.push(step)
      out.push(step)
      continue
    }
    if (event.kind === 'tool_result' || event.kind === 'error') {
      const at = open.findIndex((s) => event.tool === null || s.first.tool === event.tool)
      const step = at >= 0 ? open.splice(at, 1)[0] : undefined
      if (step) step.second = event
      else out.push({ first: event })
      continue
    }
    out.push({ first: event })
  }
  return out
}

export function passToOtlp(run: PassRun, task: PassTask, events: PassEvent[]) {
  const traceId = traceIdOf(run.id)
  const root = spanIdOf(run.id, 'root')
  const end = run.at.getTime()
  const start = end - run.durationMs
  const session = sessionOf(task.id)
  const sorted = [...events].filter((e) => e.kind !== 'cost').sort((a, b) => a.seq - b.seq)
  const ended = [...sorted].reverse().find((e) => e.kind === 'message') ?? sorted[sorted.length - 1]
  const models = splitModels(run)
  // With several models the usage goes on each model's span and not on the root, so a reader that adds up the spans
  // of a trace counts every token and cent once; the root keeps the pass's cost as `factory.cost_usd`.
  const usage = models ? { input: null, cacheRead: null, cacheCreation: null } : inputCounts(run)
  const primary = models ? primaryModel(models)! : run.model
  const given = `${task.repository}#${task.issueNumber}${task.issueTitle ? `: ${task.issueTitle}` : ''}`

  const rootSpan: Span = {
    traceId,
    spanId: root,
    name: passSpanName(run.role),
    kind: 1,
    startTimeUnixNano: nano(start),
    endTimeUnixNano: nano(end),
    attributes: attributes({
      [SESSION_ATTRIBUTE]: session,
      [OPERATION_ATTRIBUTE]: 'invoke_agent',
      [INPUT_ATTRIBUTE]: text(given),
      [OUTPUT_ATTRIBUTE]: text(ended?.content),
      'gen_ai.conversation.id': session,
      'gen_ai.system': run.harness,
      'gen_ai.request.model': primary,
      [OTHER_MODELS_ATTRIBUTE]: models
        ?.filter((m) => m.model !== primary)
        .map((m) => m.model)
        .join(','),
      'gen_ai.usage.input_tokens': usage.input,
      [CACHE_READ_ATTRIBUTE]: usage.cacheRead,
      [CACHE_CREATION_ATTRIBUTE]: usage.cacheCreation,
      'gen_ai.usage.output_tokens': models ? null : run.tokensOut,
      [COST_ATTRIBUTE]: models ? null : double(run.costUsd),
      [PROMPT_ID_ATTRIBUTE]: run.role,
      [PROMPT_REVISION_ATTRIBUTE]:
        run.promptRevision == null ? null : Math.trunc(run.promptRevision),
      [AGENT_NAME_ATTRIBUTE]: run.role,
      [AGENT_VERSION_ATTRIBUTE]: run.agentVersion,
      'factory.role': run.role,
      'factory.attempt': run.attempt,
      'factory.harness': run.harness,
      'factory.effort': run.effort,
      'factory.cost_usd': run.costUsd,
      'factory.duration_ms': run.durationMs,
      'factory.ok': run.ok,
      'factory.repository': task.repository,
      'factory.task_id': task.id,
      'factory.issue_number': task.issueNumber,
    }),
    status: run.ok ? { code: 1 } : { code: 2 },
  }

  const list = steps(events)
  const children: Span[] = list.map(({ first, second }, i) => {
    const from = first.at.getTime()
    const next = list[i + 1]?.first.at.getTime() ?? end
    const to = Math.max(from, second ? second.at.getTime() : Math.min(next, Math.max(from, end)))
    const isError = first.kind === 'error'
    const failed = isError ? first : second?.kind === 'error' ? second : undefined
    // A refusal of the trust layer is a span of its own, named for what it is, not for the tool it refused.
    const enforced = first.kind === 'enforcement'
    const name =
      first.kind === 'message' || isError || enforced ? first.kind : (first.tool ?? first.kind)
    const isTool = first.kind !== 'message' && !enforced && first.tool !== null
    return {
      traceId,
      spanId: spanIdOf(run.id, first.seq),
      parentSpanId: root,
      name,
      kind: 1,
      startTimeUnixNano: nano(from),
      endTimeUnixNano: nano(to),
      attributes: attributes({
        [SESSION_ATTRIBUTE]: session,
        [OPERATION_ATTRIBUTE]: isTool ? 'execute_tool' : 'chat',
        'factory.event.kind': first.kind,
        'factory.event.seq': first.seq,
        'gen_ai.tool.name': first.kind === 'message' || isError ? null : first.tool,
        [INPUT_ATTRIBUTE]: text(first.kind === 'tool_use' ? first.content : null),
        [OUTPUT_ATTRIBUTE]: text(
          second ? second.content : first.kind === 'tool_use' ? null : first.content,
        ),
      }),
      status: failed
        ? { code: 2, message: redactSecrets(failed.content).slice(0, 200) }
        : { code: 1 },
    }
  })

  // One span per model the pass ran, over the whole pass, with what that model took (#2017).
  const modelSpans: Span[] = (models ?? []).map((m) => {
    const counts = inputCounts(m)
    return {
      traceId,
      spanId: modelSpanIdOf(run.id, m.model),
      parentSpanId: root,
      name: m.model,
      kind: 1,
      startTimeUnixNano: nano(start),
      endTimeUnixNano: nano(end),
      attributes: attributes({
        [SESSION_ATTRIBUTE]: session,
        [OPERATION_ATTRIBUTE]: 'chat',
        'gen_ai.system': run.harness,
        'gen_ai.request.model': m.model,
        'gen_ai.usage.input_tokens': counts.input,
        [CACHE_READ_ATTRIBUTE]: counts.cacheRead,
        [CACHE_CREATION_ATTRIBUTE]: counts.cacheCreation,
        'gen_ai.usage.output_tokens': m.tokensOut,
        [COST_ATTRIBUTE]: double(m.costUsd),
      }),
      status: { code: 1 },
    }
  })

  return {
    resourceSpans: [
      {
        resource: { attributes: attributes({ 'service.name': 'loopfactory' }) },
        scopeSpans: [
          {
            scope: { name: 'loopfactory.trace' },
            spans: [rootSpan, ...modelSpans, ...children],
          },
        ],
      },
    ],
  }
}
