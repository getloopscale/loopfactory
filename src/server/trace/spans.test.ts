import { describe, expect, it } from 'vitest'

import { parseClaudeResult } from '../factory/harness-claude'

import {
  agentVersionOf,
  modelSpanIdOf,
  passToOtlp,
  sessionOf,
  spanIdOf,
  traceIdOf,
  type PassEvent,
  type PassRun,
} from './spans'

const run: PassRun = {
  id: 7,
  role: 'builder',
  harness: 'claude',
  model: 'sonnet',
  effort: 'high',
  tokensIn: 100,
  tokensOut: 50,
  attempt: 2,
  costUsd: 0.25,
  durationMs: 60_000,
  ok: true,
  at: new Date('2026-11-25T12:01:00Z'),
}
const task = { id: 42, repository: 'o/r', issueNumber: 573 }
const at = (s: number) => new Date(Date.UTC(2026, 10, 25, 12, 0, s))
const events: PassEvent[] = [
  { seq: 10, kind: 'message', tool: null, content: 'hello', at: at(1) },
  { seq: 11, kind: 'tool_use', tool: 'Bash', content: 'command: ls', at: at(2) },
  { seq: 12, kind: 'tool_result', tool: 'Bash', content: 'a.ts', at: at(3) },
  { seq: 13, kind: 'error', tool: null, content: 'boom', at: at(4) },
]

const spans = (payload = passToOtlp(run, task, events)) =>
  payload.resourceSpans[0]!.scopeSpans[0]!.spans

const attr = (span: { attributes: { key: string; value: object }[] }, key: string) =>
  span.attributes.find((a) => a.key === key)?.value

describe('passToOtlp', () => {
  it('exports a refusal of the trust layer as an enforcement span, not a tool call or a failure', () => {
    const refused: PassEvent[] = [
      { seq: 20, kind: 'tool_use', tool: 'Bash', content: 'command: rm -rf /', at: at(1) },
      {
        seq: 21,
        kind: 'enforcement',
        tool: 'Bash',
        content: 'Blocked by the trust layer: a destructive shell command',
        at: at(2),
      },
    ]
    const [, , enforcement] = spans(passToOtlp(run, task, refused))
    expect(enforcement!.name).toBe('enforcement')
    expect(enforcement!.status).toEqual({ code: 1 })
    expect(attr(enforcement!, 'factory.event.kind')).toEqual({ stringValue: 'enforcement' })
    expect(attr(enforcement!, 'gen_ai.operation.name')).toEqual({ stringValue: 'chat' })
  })

  it('carries the root attributes, the session and one child per step', () => {
    const payload = passToOtlp(run, task, events)
    expect(payload.resourceSpans[0]!.resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'loopfactory' } },
    ])
    const [root, ...children] = spans(payload)
    expect(root!.name).toBe('builder pass')
    expect(attr(root!, 'session.id')).toEqual({ stringValue: sessionOf(42) })
    expect(attr(root!, 'factory.role')).toEqual({ stringValue: 'builder' })
    expect(attr(root!, 'factory.attempt')).toEqual({ intValue: '2' })
    expect(attr(root!, 'gen_ai.request.model')).toEqual({ stringValue: 'sonnet' })
    expect(attr(root!, 'gen_ai.usage.input_tokens')).toEqual({ intValue: '100' })
    expect(attr(root!, 'gen_ai.usage.output_tokens')).toEqual({ intValue: '50' })
    expect(attr(root!, 'factory.cost_usd')).toEqual({ doubleValue: 0.25 })
    expect(attr(root!, 'gen_ai.usage.cost')).toEqual({ doubleValue: 0.25 })
    expect(attr(root!, 'factory.duration_ms')).toEqual({ intValue: '60000' })
    expect(attr(root!, 'factory.ok')).toEqual({ boolValue: true })
    expect(attr(root!, 'factory.repository')).toEqual({ stringValue: 'o/r' })
    expect(attr(root!, 'factory.task_id')).toEqual({ intValue: '42' })
    expect(attr(root!, 'factory.issue_number')).toEqual({ intValue: '573' })
    expect(children.map((c) => c.name)).toEqual(['message', 'Bash', 'error'])
    expect(attr(children[1]!, 'output.value')).toEqual({ stringValue: 'a.ts' })
    expect(attr(children[1]!, 'input.value')).toEqual({ stringValue: 'command: ls' })
    expect(attr(children[1]!, 'factory.output')).toBeUndefined()
    expect(attr(children[1]!, 'factory.input')).toBeUndefined()
    expect(children[2]!.status.code).toBe(2)
    expect(children.every((c) => c.parentSpanId === root!.spanId)).toBe(true)
  })

  it('sends a whole dollar of cost as a number, and no cost when the pass measured none', () => {
    const [root] = spans(passToOtlp({ ...run, costUsd: 1 }, task, events))
    expect(attr(root!, 'gen_ai.usage.cost')).toEqual({ doubleValue: 1 })
    const [unmeasured] = spans(passToOtlp({ ...run, costUsd: null }, task, events))
    expect(attr(unmeasured!, 'gen_ai.usage.cost')).toBeUndefined()
    const [, child] = spans()
    expect(attr(child!, 'gen_ai.usage.cost')).toBeUndefined()
  })

  it('sends no cache counts and the whole input when the pass reported none', () => {
    const [root] = spans(passToOtlp({ ...run, cacheReadTokens: null }, task, events))
    expect(attr(root!, 'gen_ai.usage.input_tokens')).toEqual({ intValue: '100' })
    expect(attr(root!, 'gen_ai.usage.cache_read_input_tokens')).toBeUndefined()
    expect(attr(root!, 'gen_ai.usage.cache_creation_input_tokens')).toBeUndefined()
  })

  it('a Claude pass with cache reads sends the three input counts apart, adding up to its input', () => {
    const result = parseClaudeResult(
      0,
      JSON.stringify({
        result: 'done',
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 30,
          output_tokens: 7,
        },
      }),
      '',
    )
    const claudeRun: PassRun = {
      ...run,
      tokensIn: result.tokensIn ?? null,
      tokensOut: result.tokensOut ?? null,
      cacheReadTokens: result.cacheReadTokens ?? null,
      cacheCreationTokens: result.cacheCreationTokens ?? null,
    }
    const [root] = spans(passToOtlp(claudeRun, task, events))
    const counts = [
      'gen_ai.usage.input_tokens',
      'gen_ai.usage.cache_read_input_tokens',
      'gen_ai.usage.cache_creation_input_tokens',
    ].map((key) => Number((attr(root!, key) as { intValue: string }).intValue))
    expect(counts).toEqual([10, 30, 20])
    expect(counts.reduce((a, b) => a + b, 0)).toBe(result.tokensIn)
    expect(result.tokensIn).toBe(60)
  })

  it('gives the same ids for the same pass, and other ids for another', () => {
    const again = spans(passToOtlp(run, task, [...events].reverse()))
    expect(again.map((s) => s.spanId)).toEqual(spans().map((s) => s.spanId))
    expect(again[0]!.traceId).toBe(traceIdOf(7))
    expect(traceIdOf(7)).toMatch(/^[0-9a-f]{32}$/)
    expect(spanIdOf(7, 10)).toMatch(/^[0-9a-f]{16}$/)
    expect(traceIdOf(8)).not.toBe(traceIdOf(7))
    expect(spanIdOf(8, 10)).not.toBe(spanIdOf(7, 10))
  })

  // LoopTrace never replaces a span, and an outcome or a verdict reaches a pass's trace days after the pass was
  // sent, by these ids alone. Changing how they are derived splits every pass already sent from what comes later,
  // as a rename did on 2026-12-28, so the values are pinned here.
  it('keeps the ids of a pass the same across releases', () => {
    expect(traceIdOf(7)).toBe('21510431504842bd1ae6668fcaa8608f')
    expect(spanIdOf(7, 'root')).toBe('2202b01da0a957e9')
    expect(spanIdOf(7, 10)).toBe('d50c45ba2dc8dfee')
  })

  it('puts the redacted input.value and output.value on the root and on each step', () => {
    const secret = 'ghp_' + 'a'.repeat(30)
    const withSecrets: PassEvent[] = [
      { seq: 1, kind: 'tool_use', tool: 'Bash', content: `curl -H token ${secret}`, at: at(1) },
      { seq: 2, kind: 'tool_result', tool: 'Bash', content: `echoed ${secret}`, at: at(2) },
      { seq: 3, kind: 'message', tool: null, content: `done with ${secret}`, at: at(3) },
      { seq: 4, kind: 'cost', tool: null, content: '0.25', at: at(4) },
    ]
    const [root, tool, message] = spans(
      passToOtlp(run, { ...task, issueTitle: `Fix ${secret}` }, withSecrets),
    )
    expect(attr(root!, 'input.value')).toEqual({ stringValue: 'o/r#573: Fix [redacted]' })
    expect(attr(root!, 'output.value')).toEqual({ stringValue: 'done with [redacted]' })
    expect(attr(tool!, 'input.value')).toEqual({ stringValue: 'curl -H token [redacted]' })
    expect(attr(tool!, 'output.value')).toEqual({ stringValue: 'echoed [redacted]' })
    expect(attr(message!, 'input.value')).toBeUndefined()
    expect(attr(message!, 'output.value')).toEqual({ stringValue: 'done with [redacted]' })
    expect(JSON.stringify(spans(passToOtlp(run, task, withSecrets)))).not.toContain(secret)
  })

  // LoopTrace counts a tool's errors from the status of the spans that carry its `gen_ai.tool.name` (#1889).
  it('counts a failed tool call as an error of that tool', () => {
    const secret = 'ghp_' + 'a'.repeat(30)
    for (const tool of [null, 'Bash']) {
      const failed: PassEvent[] = [
        { seq: 1, kind: 'tool_use', tool: 'Bash', content: 'command: make', at: at(1) },
        { seq: 2, kind: 'error', tool, content: `make: failed with ${secret}`, at: at(2) },
      ]
      const [, ...children] = spans(passToOtlp(run, task, failed))
      expect(children).toHaveLength(1)
      const [call] = children
      expect(call!.name).toBe('Bash')
      expect(attr(call!, 'gen_ai.tool.name')).toEqual({ stringValue: 'Bash' })
      expect(attr(call!, 'gen_ai.operation.name')).toEqual({ stringValue: 'execute_tool' })
      expect(attr(call!, 'output.value')).toEqual({ stringValue: 'make: failed with [redacted]' })
      expect(call!.status).toEqual({ code: 2, message: 'make: failed with [redacted]' })
      expect(children.some((c) => c.name === 'error')).toBe(false)
    }
  })

  it('answers the oldest open call with a result stored with no tool', () => {
    const claude: PassEvent[] = [
      { seq: 1, kind: 'tool_use', tool: 'Read', content: 'file_path: a.ts', at: at(1) },
      { seq: 2, kind: 'tool_use', tool: 'Bash', content: 'command: ls', at: at(2) },
      { seq: 3, kind: 'tool_result', tool: null, content: 'export {}', at: at(3) },
      { seq: 4, kind: 'error', tool: null, content: 'ls: no such file', at: at(4) },
      { seq: 5, kind: 'error', tool: null, content: 'usage limit reached', at: at(5) },
    ]
    const [, read, bash, error] = spans(passToOtlp(run, task, claude))
    expect(read!.name).toBe('Read')
    expect(read!.status.code).toBe(1)
    expect(attr(read!, 'output.value')).toEqual({ stringValue: 'export {}' })
    expect(bash!.name).toBe('Bash')
    expect(bash!.status).toEqual({ code: 2, message: 'ls: no such file' })
    expect(error!.name).toBe('error')
    expect(error!.status.code).toBe(2)
    expect(attr(error!, 'gen_ai.tool.name')).toBeUndefined()
  })

  it('names the operation of each kind of span', () => {
    const [root, message, tool, error] = spans()
    expect(attr(root!, 'gen_ai.operation.name')).toEqual({ stringValue: 'invoke_agent' })
    expect(attr(message!, 'gen_ai.operation.name')).toEqual({ stringValue: 'chat' })
    expect(attr(tool!, 'gen_ai.operation.name')).toEqual({ stringValue: 'execute_tool' })
    expect(attr(error!, 'gen_ai.operation.name')).toEqual({ stringValue: 'chat' })
  })

  it('names the prompt and its integer revision on the root span', () => {
    const [root, child] = spans(passToOtlp({ ...run, promptRevision: 31 }, task, events))
    expect(attr(root!, 'prompt.id')).toEqual({ stringValue: 'builder' })
    expect(attr(root!, 'prompt.revision')).toEqual({ intValue: '31' })
    expect(attr(child!, 'prompt.id')).toBeUndefined()
    const [factoryDefault] = spans(passToOtlp({ ...run, promptRevision: 0 }, task, events))
    expect(attr(factoryDefault!, 'prompt.revision')).toEqual({ intValue: '0' })
    const [unread] = spans(passToOtlp({ ...run, promptRevision: null }, task, events))
    expect(attr(unread!, 'prompt.id')).toEqual({ stringValue: 'builder' })
    expect(attr(unread!, 'prompt.revision')).toBeUndefined()
  })

  it('names the agent and the configuration version it ran under', () => {
    const version = agentVersionOf({ overlayRevision: 31 })
    const [root, ...children] = spans(passToOtlp({ ...run, agentVersion: version }, task, events))
    expect(attr(root!, 'agent.name')).toEqual({ stringValue: 'builder' })
    expect(attr(root!, 'agent.version')).toEqual({ stringValue: 'overlay-31' })
    expect(children.every((c) => attr(c, 'agent.name') === undefined)).toBe(true)
    expect(children.every((c) => attr(c, 'agent.version') === undefined)).toBe(true)
    for (const role of ['planner', 'reviewer', 'merger', 'security', 'lens', 'code']) {
      const [other] = spans(passToOtlp({ ...run, role, agentVersion: version }, task, events))
      expect(attr(other!, 'agent.name')).toEqual({ stringValue: role })
      expect(other!.name).toBe(`${role} pass`)
    }
  })

  it('sends no version for a pass recorded before versions were', () => {
    const [root] = spans(passToOtlp({ ...run, agentVersion: null }, task, events))
    expect(attr(root!, 'agent.name')).toEqual({ stringValue: 'builder' })
    expect(attr(root!, 'agent.version')).toBeUndefined()
  })

  it('re-exports a pass with the same ids and the same agent attributes', () => {
    const versioned = { ...run, agentVersion: agentVersionOf({ overlayRevision: 31 }) }
    const first = spans(passToOtlp(versioned, task, events))
    const again = spans(passToOtlp(versioned, task, [...events].reverse()))
    expect(again.map((s) => s.spanId)).toEqual(first.map((s) => s.spanId))
    for (const key of ['agent.name', 'agent.version'])
      expect(attr(again[0]!, key)).toEqual(attr(first[0]!, key))
  })

  it('versions the overlay revision and, for the factory, the configuration commit', () => {
    const commit = 'a'.repeat(12) + 'b'.repeat(28)
    expect(agentVersionOf({ overlayRevision: 31 })).toBe('overlay-31')
    expect(agentVersionOf({ overlayRevision: null })).toBe('overlay-none')
    expect(agentVersionOf({ overlayRevision: 31, configurationCommit: commit })).toBe(
      'overlay-31+config-aaaaaaaaaaaa',
    )
    expect(agentVersionOf({ overlayRevision: null, configurationCommit: null })).toBe(
      'overlay-none+config-unknown',
    )
    expect(agentVersionOf({ overlayRevision: 32 })).not.toBe(
      agentVersionOf({ overlayRevision: 31 }),
    )
    expect(agentVersionOf({ overlayRevision: 31, configurationCommit: 'c'.repeat(40) })).not.toBe(
      agentVersionOf({ overlayRevision: 31, configurationCommit: commit }),
    )
  })
})

describe('a pass that ran several models (#2017)', () => {
  const haiku = {
    model: 'claude-haiku-4-5',
    costUsd: 0.1,
    tokensIn: 45,
    tokensOut: 10,
    cacheReadTokens: 5,
    cacheCreationTokens: 0,
  }
  const opus = {
    model: 'claude-opus-5-5',
    costUsd: 1.2,
    tokensIn: 420,
    tokensOut: 50,
    cacheReadTokens: 300,
    cacheCreationTokens: 20,
  }
  const sonnet = { model: 'claude-sonnet-5-5', costUsd: 0.2 }
  const multi: PassRun = {
    ...run,
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    tokensIn: 465,
    tokensOut: 60,
    cacheReadTokens: 305,
    cacheCreationTokens: 20,
    costUsd: 1.5,
    modelUsage: [haiku, opus, sonnet],
  }
  const modelSpans = (list: ReturnType<typeof spans>) =>
    list.filter(
      (s) => s.spanId !== spanIdOf(7, 'root') && attr(s, 'factory.event.seq') === undefined,
    )
  const int = (v: object | undefined) => Number((v as { intValue?: string })?.intValue ?? 0)
  const dbl = (v: object | undefined) => (v as { doubleValue?: number })?.doubleValue ?? 0

  it('names the costliest model on the root and the others beside it', () => {
    const [root] = spans(passToOtlp(multi, task, events))
    expect(attr(root!, 'gen_ai.request.model')).toEqual({ stringValue: 'claude-opus-5-5' })
    expect(attr(root!, 'factory.other_models')).toEqual({
      stringValue: 'claude-haiku-4-5,claude-sonnet-5-5',
    })
    expect(attr(root!, 'factory.cost_usd')).toEqual({ doubleValue: 1.5 })
  })

  it('sends one span per model under the root, each with its own model, tokens and cost', () => {
    const list = spans(passToOtlp(multi, task, events))
    const models = modelSpans(list)
    expect(models.map((s) => s.name)).toEqual([
      'claude-haiku-4-5',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ])
    for (const span of models) {
      expect(span.parentSpanId).toBe(spanIdOf(7, 'root'))
      expect(span.traceId).toBe(traceIdOf(7))
      expect(attr(span, 'gen_ai.request.model')).toEqual({ stringValue: span.name })
    }
    const opusSpan = models.find((s) => s.name === 'claude-opus-5-5')!
    expect(attr(opusSpan, 'gen_ai.usage.input_tokens')).toEqual({ intValue: '100' })
    expect(attr(opusSpan, 'gen_ai.usage.cache_read_input_tokens')).toEqual({ intValue: '300' })
    expect(attr(opusSpan, 'gen_ai.usage.cache_creation_input_tokens')).toEqual({
      intValue: '20',
    })
    expect(attr(opusSpan, 'gen_ai.usage.output_tokens')).toEqual({ intValue: '50' })
    expect(attr(opusSpan, 'gen_ai.usage.cost')).toEqual({ doubleValue: 1.2 })
    // A model that measured only its cost says only that.
    const sonnetSpan = models.find((s) => s.name === 'claude-sonnet-5-5')!
    expect(attr(sonnetSpan, 'gen_ai.usage.cost')).toEqual({ doubleValue: 0.2 })
    expect(attr(sonnetSpan, 'gen_ai.usage.input_tokens')).toBeUndefined()
    // The transcript's steps are still there, one each.
    expect(list.filter((s) => attr(s, 'factory.event.seq') !== undefined)).toHaveLength(3)
  })

  it('counts every token and cent once across the trace', () => {
    const list = spans(passToOtlp(multi, task, events))
    const total = (key: string) => list.reduce((a, s) => a + int(attr(s, key)), 0)
    const cost = list.reduce((a, s) => a + dbl(attr(s, 'gen_ai.usage.cost')), 0)
    expect(cost).toBeCloseTo(1.5, 9)
    // Uncached input plus the cache counts add up to everything read.
    expect(
      total('gen_ai.usage.input_tokens') +
        total('gen_ai.usage.cache_read_input_tokens') +
        total('gen_ai.usage.cache_creation_input_tokens'),
    ).toBe(465)
    expect(total('gen_ai.usage.output_tokens')).toBe(60)
    const [root] = list
    expect(attr(root!, 'gen_ai.usage.cost')).toBeUndefined()
    expect(attr(root!, 'gen_ai.usage.input_tokens')).toBeUndefined()
    expect(attr(root!, 'gen_ai.usage.output_tokens')).toBeUndefined()
  })

  it('sends the same model span ids on every export, whatever the order, and none of the others', () => {
    const ids = (r: PassRun) =>
      modelSpans(spans(passToOtlp(r, task, events)))
        .map((s) => s.spanId)
        .sort()
    const first = ids(multi)
    expect(ids({ ...multi, modelUsage: [sonnet, opus, haiku] })).toEqual(first)
    expect(first).toContain(modelSpanIdOf(7, 'claude-opus-5-5'))
    expect(new Set(first).size).toBe(3)
    const others = [spanIdOf(7, 'root'), ...events.map((e) => spanIdOf(7, e.seq))]
    for (const id of first) expect(others).not.toContain(id)
  })

  it('exports a pass with one model, no breakdown or an unusable one as before', () => {
    const before = passToOtlp({ ...multi, modelUsage: undefined }, task, events)
    const rootOf = (r: PassRun) => spans(passToOtlp(r, task, events))[0]!
    for (const modelUsage of [
      null,
      [],
      [opus],
      [opus, { ...haiku, costUsd: Number.NaN }],
      [opus, { ...opus }],
      [opus, { ...haiku, model: '' }],
    ]) {
      const payload = passToOtlp({ ...multi, modelUsage }, task, events)
      expect(payload).toEqual(before)
    }
    const root = rootOf({ ...multi, modelUsage: null })
    expect(attr(root, 'gen_ai.request.model')).toEqual({ stringValue: 'claude-opus-5-5' })
    expect(attr(root, 'gen_ai.usage.cost')).toEqual({ doubleValue: 1.5 })
    expect(attr(root, 'factory.other_models')).toBeUndefined()
    // A pass that names no model still claims none.
    const none = rootOf({ ...multi, model: null, modelUsage: null })
    expect(attr(none, 'gen_ai.request.model')).toBeUndefined()
  })

  it('goes from a Claude result to the spans with the measured shares', () => {
    const parsed = parseClaudeResult(
      0,
      JSON.stringify({
        result: 'x',
        total_cost_usd: 1.3,
        modelUsage: {
          'claude-haiku-4-5': { inputTokens: 40, outputTokens: 10, costUSD: 0.1 },
          'claude-opus-5-5': { inputTokens: 100, outputTokens: 50, costUSD: 1.2 },
        },
      }),
      '',
    )
    const list = spans(
      passToOtlp(
        { ...multi, model: parsed.model!, modelUsage: parsed.modelUsage, costUsd: 1.3 },
        task,
        events,
      ),
    )
    expect(attr(list[0]!, 'gen_ai.request.model')).toEqual({ stringValue: 'claude-opus-5-5' })
    expect(modelSpans(list).map((s) => [s.name, dbl(attr(s, 'gen_ai.usage.cost'))])).toEqual([
      ['claude-haiku-4-5', 0.1],
      ['claude-opus-5-5', 1.2],
    ])
  })
})
