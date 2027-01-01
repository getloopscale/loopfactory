import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { CODEX_DEFAULT_MODEL } from './engine-models'
import { FakeSandbox } from './fake-sandbox'
import { providerRefusal } from './harness'
import { parseClaudeResult } from './harness-claude'
import { codexHarness, parseCodexResult } from './harness-codex'
import { parseLoopcodeResult } from './harness-loopcode'
import { loopcodeEvents } from './transcript'

/**
 * What the pinned CLIs printed for a refusal of the provider, recorded on 2026-11-29 and kept verbatim
 * (`src/test/recorded/`), so a parser is tested against the CLI's own output and not only a format it assumes (#1063).
 * Claude Code 2.1.319: the 401 is the real API's answer to an invalid key; the 429 and the 500 are the CLI's
 * answer to a local server that returned the Anthropic API's error bodies. Codex 0.166.0: all three are its answer to
 * a local server (a custom provider with no retries), since the OpenAI API was not reachable from where they were
 * recorded. No real quota of either account was spent to record one.
 */
function recorded(name: string): string {
  return readFileSync(join(__dirname, '../../test/recorded', `${name}.jsonl`), 'utf8')
}

describe('a refusal recorded from Claude Code 2.1.319 (#1063)', () => {
  it.each([
    ['unauthorized', 'unauthorized'],
    ['quota', 'quota'],
    ['5xx', 'transient'],
  ] as const)('reads the recorded %s as %s', (name, refusal) => {
    const result = parseClaudeResult(1, recorded(`claude-2.1.319-${name}`), '')
    expect(result.ok).toBe(false)
    expect(providerRefusal(result)).toBe(refusal)
  })
})

describe('a refusal recorded from Codex 0.166.0 (#1063)', () => {
  it.each([
    ['unauthorized', 'unauthorized'],
    ['quota', 'quota'],
    ['5xx', 'transient'],
  ] as const)('reads the recorded %s as %s', (name, refusal) => {
    const result = parseCodexResult(1, recorded(`codex-0.166.0-${name}`), '')
    expect(result.ok).toBe(false)
    expect(providerRefusal(result)).toBe(refusal)
  })
})

/**
 * What Codex 0.166.0 printed on 2027-01-01 for a pass that answered, kept verbatim: its answer to a local server
 * standing in for the Responses API (a custom provider), started with `-m gpt-6.1-terra`. No event names the model,
 * not even `turn.completed`, so the pass knows its model only from what the factory told Codex (#2042).
 */
describe('a pass recorded from Codex 0.166.0 with no model in its stream (#2042)', () => {
  it('is recorded with the model the factory passed, and priced on it', async () => {
    const stdout = recorded('codex-0.166.0-success')
    expect(stdout).not.toContain('"model"')
    const sandbox = new FakeSandbox(() => ({ stdout }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const harness = codexHarness({ kind: 'api-key', secret: 'k' })

    const result = await harness.run(backend, { prompt: 'P', cwd: '/work', timeoutMs: 5 })

    expect(sandbox.backend.commands.at(-1)).toContain(`exec -m ${CODEX_DEFAULT_MODEL} `)
    expect(harness.model).toBe(CODEX_DEFAULT_MODEL)
    expect(result).toMatchObject({
      ok: true,
      summary: 'The README says: hello from the fixture.',
      sessionId: '01a2d324-4dfc-7050-b34d-0a5ed5d97c89',
      model: CODEX_DEFAULT_MODEL,
      tokensIn: 12_480,
      tokensOut: 312,
      cacheReadTokens: 9_216,
      costEstimated: true,
    })
    // gpt-6.1-terra: 3264 uncached input at $1, 9216 cached at $0.05, 312 output at $5, per million.
    expect(result.costUsd).toBeCloseTo(0.0052848, 10)
  })
})

/**
 * What lpzcode 0.29.3 printed on 2026-12-15, kept verbatim. Each is the CLI's answer to a local server standing in
 * for OpenRouter (`OPENROUTER_API_BASE_URL`): a model that calls `update_plan` and then answers, and the API's 401,
 * 429 and 500. No real model was called to record them.
 */
describe('a pass recorded from LoopCode 0.29.3', () => {
  it('yields the tool call, its result and the message as events, and reads the result', () => {
    const stdout = recorded('loopcode-0.29.3-tool')
    const events = stdout.split('\n').flatMap(loopcodeEvents)
    expect(events).toEqual([
      { kind: 'tool_use', tool: 'update_plan', content: '' },
      { kind: 'tool_result', tool: 'update_plan', content: 'update_plan completed' },
      { kind: 'message', content: 'The README says: hello from the fixture.' },
      { kind: 'cost', content: '2407 tokens in, 67 out' },
    ])
    expect(parseLoopcodeResult(0, stdout, '')).toEqual({
      ok: true,
      summary: 'The README says: hello from the fixture.',
      sessionId: 'exec-4b699a08-bb63-4d42-851a-4c71c7f0aad2',
      tokensIn: 2407,
      tokensOut: 67,
    })
  })

  it('resumes the same session', () => {
    const result = parseLoopcodeResult(0, recorded('loopcode-0.29.3-resume'), '')
    expect(result).toMatchObject({
      ok: true,
      sessionId: 'exec-4b699a08-bb63-4d42-851a-4c71c7f0aad2',
    })
  })

  it.each([
    ['unauthorized', 'unauthorized'],
    ['quota', 'quota'],
    ['5xx', 'transient'],
  ] as const)('reads the recorded %s as %s', (name, refusal) => {
    const result = parseLoopcodeResult(1, recorded(`loopcode-0.29.3-${name}`), '')
    expect(result.ok).toBe(false)
    expect(providerRefusal(result)).toBe(refusal)
  })
})
