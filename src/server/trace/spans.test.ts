import { describe, expect, it } from 'vitest'

import { parseClaudeResult } from '../factory/harness-claude'

import {
  agentVersionOf,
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
