import { bundles } from './skill-source'
import { emptyConfig, selectSkills } from './skill-catalog'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  answerOf,
  executeAgent,
  buildPrompt,
  installFailureRule,
  providerRefusal,
  SUMMARY_MAX,
} from './harness'
import {
  anthropicEgress,
  CLAUDE_CODE_VERSION,
  claudeCodeHarness,
  claudeCredentialFromEnv,
  parseClaudeResult,
  RESULT_QUIET_MS,
  resultLine,
} from './harness-claude'
import type { ActivePass } from './harness'
import type { AgentEvent } from './transcript'
import { codexHarness } from './harness-codex'
import { loopcodeHarness } from './harness-loopcode'
import {
  ClaudeStreamBackend,
  StreamingFakeBackend,
  FakeBackend,
  FakeSandbox,
  type ClaudeScript,
} from './fake-sandbox'

describe('parseClaudeResult', () => {
  it('keeps the whole answer apart when it is longer than the summary', () => {
    const answer = 'x'.repeat(SUMMARY_MAX + 10_000)

    const result = parseClaudeResult(0, JSON.stringify({ result: answer }), '')

    expect(result.summary).toHaveLength(SUMMARY_MAX)
    expect(result.answer).toBe(answer)
    expect(answerOf(result)).toBe(answer)
  })

  it('reads the answer and the cost of a finished run', () => {
    expect(
      parseClaudeResult(
        0,
        JSON.stringify({ is_error: false, result: 'done', total_cost_usd: 0.4 }),
        '',
      ),
    ).toEqual({ ok: true, summary: 'done', costUsd: 0.4 })
  })

  it('reads the tokens, counting what was read from the cache as input', () => {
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
    expect(result).toMatchObject({ tokensIn: 60, tokensOut: 7 })
    // The cached part of that input, apart (#1897).
    expect(result).toMatchObject({ cacheReadTokens: 30, cacheCreationTokens: 20 })
    const bare = parseClaudeResult(0, JSON.stringify({ result: 'x' }), '')
    expect(bare).not.toHaveProperty('tokensIn')
    expect(bare).not.toHaveProperty('cacheReadTokens')
    expect(bare).not.toHaveProperty('cacheCreationTokens')
  })

  it('reads the model Claude reports it ran, when it reports exactly one', () => {
    const run = (modelUsage: object) =>
      parseClaudeResult(0, JSON.stringify({ result: 'x', modelUsage }), '')
    expect(run({ 'claude-opus-4': {} })).toMatchObject({ model: 'claude-opus-4' })
    expect(run({ a: {}, b: {} })).toMatchObject({ model: null })
    expect(run({})).not.toHaveProperty('model')
    expect(parseClaudeResult(0, JSON.stringify({ result: 'x' }), '')).not.toHaveProperty('model')
  })

  it('keeps what each model took when Claude reports several, and names the costliest (#2017)', () => {
    const result = parseClaudeResult(
      0,
      JSON.stringify({
        result: 'x',
        total_cost_usd: 1.3,
        modelUsage: {
          'claude-haiku-4-5': {
            inputTokens: 40,
            outputTokens: 10,
            cacheReadInputTokens: 5,
            cacheCreationInputTokens: 0,
            webSearchRequests: 0,
            costUSD: 0.1,
            contextWindow: 200000,
          },
          'claude-opus-5-5': {
            inputTokens: 100,
            outputTokens: 50,
            cacheReadInputTokens: 300,
            cacheCreationInputTokens: 20,
            costUSD: 1.2,
          },
        },
      }),
      '',
    )
    // The costliest is listed second: the name comes from the cost, not the order.
    expect(result.model).toBe('claude-opus-5-5')
    expect(result.modelUsage).toEqual([
      {
        model: 'claude-haiku-4-5',
        costUsd: 0.1,
        tokensIn: 45,
        tokensOut: 10,
        cacheReadTokens: 5,
        cacheCreationTokens: 0,
      },
      {
        model: 'claude-opus-5-5',
        costUsd: 1.2,
        tokensIn: 420,
        tokensOut: 50,
        cacheReadTokens: 300,
        cacheCreationTokens: 20,
      },
    ])
  })

  it('names the first model by name when two took the same cost', () => {
    const result = parseClaudeResult(
      0,
      JSON.stringify({
        result: 'x',
        total_cost_usd: 1,
        modelUsage: { zeta: { costUSD: 0.5 }, alpha: { costUSD: 0.5 } },
      }),
      '',
    )
    expect(result.model).toBe('alpha')
    expect(result.modelUsage?.map((m) => m.model)).toEqual(['zeta', 'alpha'])
  })

  it('keeps no breakdown and names no model when any share of several is not measured', () => {
    const run = (modelUsage: object) =>
      parseClaudeResult(0, JSON.stringify({ result: 'x', total_cost_usd: 1, modelUsage }), '')
    const cases = [
      { a: { costUSD: 0.5 }, b: { inputTokens: 3 } },
      { a: { costUSD: 0.5 }, b: { costUSD: 'half' } },
      { a: { costUSD: 0.5 }, b: { costUSD: -0.5 } },
      { a: { costUSD: 0.5 }, b: null },
      // The shares do not add up to the pass's cost.
      { a: { costUSD: 0.5 }, b: { costUSD: 0.2 } },
    ]
    for (const usage of cases) {
      const result = run(usage)
      expect(result.model).toBeNull()
      expect(result).not.toHaveProperty('modelUsage')
    }
    const noTotal = parseClaudeResult(
      0,
      JSON.stringify({ result: 'x', modelUsage: { a: { costUSD: 0.5 }, b: { costUSD: 0.5 } } }),
      '',
    )
    expect(noTotal.model).toBeNull()
    expect(noTotal).not.toHaveProperty('modelUsage')
  })

  it('keeps the breakdown of a single model, and its name as before', () => {
    const result = parseClaudeResult(
      0,
      JSON.stringify({
        result: 'x',
        total_cost_usd: 0.4,
        modelUsage: { 'claude-opus-5-5': { costUSD: 0.4, inputTokens: 7, outputTokens: 3 } },
      }),
      '',
    )
    expect(result.model).toBe('claude-opus-5-5')
    expect(result.modelUsage).toEqual([
      { model: 'claude-opus-5-5', costUsd: 0.4, tokensIn: 7, tokensOut: 3 },
    ])
  })

  it('says which model and effort the agent was told to use', () => {
    const told = claudeCodeHarness(
      { kind: 'api-key', secret: 'k' },
      { model: 'opus', effort: 'high' },
    )
    expect(told).toMatchObject({ model: 'opus', effort: 'high' })
  })

  it('is not ok when claude reports an error, even with exit code 0', () => {
    const result = parseClaudeResult(
      0,
      JSON.stringify({ is_error: true, result: 'Invalid API key' }),
      '',
    )
    expect(result).toMatchObject({ ok: false, summary: 'Invalid API key' })
  })

  it('is not ok on a non-zero exit', () => {
    expect(parseClaudeResult(1, JSON.stringify({ is_error: false, result: 'x' }), '').ok).toBe(
      false,
    )
  })

  it('is ok when the turn ended with a result and only the process outlived it', () => {
    // A command the agent left in the background keeps claude alive after its last word, until the
    // factory's timeout kills it: the work was finished, and the checks judge it.
    expect(
      parseClaudeResult(
        124,
        JSON.stringify({ is_error: false, result: 'done', total_cost_usd: 0.5, session_id: 's' }),
        '',
      ),
    ).toEqual({ ok: true, summary: 'done', costUsd: 0.5, sessionId: 's' })
  })

  it('is not ok when the process was killed after a result that is an error', () => {
    expect(
      parseClaudeResult(124, JSON.stringify({ is_error: true, result: 'Invalid API key' }), '').ok,
    ).toBe(false)
  })

  it('keeps the tail of the output when there is no JSON', () => {
    const result = parseClaudeResult(2, 'boom', 'segfault')
    expect(result.ok).toBe(false)
    expect(result.summary).toContain('exited 2')
    expect(result.summary).toContain('segfault')
  })
})

describe('claudeCodeHarness', () => {
  it('feeds the prompt by file and carries only a placeholder key', async () => {
    const sandbox = new FakeSandbox(() => ({
      stdout: JSON.stringify({ is_error: false, result: 'ok' }),
    }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })

    const result = await claudeCodeHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
      prompt: 'PROMPT',
      cwd: '/vercel/work',
      timeoutMs: 5,
    })

    expect(result.ok).toBe(true)
    expect(sandbox.backend.files.get('/tmp/factory-prompt.md')).toBe('PROMPT')
    const [command] = sandbox.backend.commands
    expect(command).toContain("cd '/vercel/work' &&")
    expect(command).toContain('claude -p')
    expect(command).toContain('< /tmp/factory-prompt.md')
    expect(command).toContain('ANTHROPIC_API_KEY=placeholder-not-a-secret')
  })
})

describe('claudeCodeHarness in a directory with a space', () => {
  it('changes into the directory, and runs nothing that follows the space', async () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-cwd-'))
    const cwd = join(root, "work dir; touch pwned '$(x)")
    mkdirSync(cwd)
    try {
      const sandbox = new FakeSandbox(() => ({
        stdout: JSON.stringify({ is_error: false, result: 'ok' }),
      }))
      const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })

      await claudeCodeHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
        prompt: 'P',
        cwd,
        timeoutMs: 5,
      })

      const [command] = sandbox.backend.commands
      const cd = command!.slice(0, command!.indexOf(' && '))
      const pwd = execFileSync('sh', ['-c', `${cd} && pwd -P`], { cwd: root, encoding: 'utf8' })
      expect(pwd.trim()).toBe(realpathSync(cwd))
      expect(existsSync(join(root, 'pwned'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('claudeCodeHarness interactive', () => {
  it('answers the command of its own CLI on a session, and refuses an id that is not a UUID', () => {
    const harness = claudeCodeHarness({ kind: 'api-key', secret: 'k' })
    const id = '019a0000-0000-7000-8000-000000000001'
    const command = harness.interactive?.(id)
    expect(command).toContain(`$HOME/.local/bin/claude --resume ${id}`)
    expect(command).toContain('ANTHROPIC_API_KEY=placeholder-not-a-secret')
    expect(command).not.toContain('-p ')
    expect(command).not.toContain('--dangerously-skip-permissions')
    expect(() => harness.interactive?.('x; rm -rf /')).toThrow(/UUID/)
  })

  it('reaches platform.claude.com only for a terminal, with no credential, on either login (#1120)', async () => {
    for (const credential of [
      { kind: 'api-key' as const, secret: 'k' },
      { kind: 'subscription' as const, secret: 't' },
    ]) {
      const harness = claudeCodeHarness(credential)
      expect(harness.interactiveEgress?.()).toEqual([{ domain: 'platform.claude.com' }])
      // A headless pass keeps the one signed API rule.
      expect(await harness.egress()).toEqual([anthropicEgress(credential)])
    }
  })
})

describe('claudeCodeHarness preparing a sandbox', () => {
  it('installs a pinned Claude Code, and runs that install rather than whatever is on the PATH', async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: JSON.stringify({ result: 'ok' }) }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const harness = claudeCodeHarness({ kind: 'subscription', secret: 't' })

    await harness.prepare?.(backend)
    await harness.run(backend, { prompt: 'P', cwd: '/w', timeoutMs: 5 })

    expect(sandbox.backend.commands[0]).toContain(
      `@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`,
    )
    expect(sandbox.backend.commands.at(-1)).toContain('$HOME/.local/bin/claude -p')
  })

  it('stops with what the install printed when claude does not run', async () => {
    const sandbox = new FakeSandbox((c) =>
      c.includes('--version') ? { exitCode: 127, stderr: 'not found' } : { stdout: 'npm ERR! 403' },
    )
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })

    await expect(
      claudeCodeHarness({ kind: 'api-key', secret: 'k' }).prepare?.(backend),
    ).rejects.toThrow(/claude did not install: npm ERR! 403/)
  })
})

describe('claudeCodeHarness with a subscription', () => {
  it('carries a placeholder for the OAuth token and none for an API key', async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: JSON.stringify({ result: 'ok' }) }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })

    await claudeCodeHarness({ kind: 'subscription', secret: 't' }).run(backend, {
      prompt: 'P',
      cwd: '/w',
      timeoutMs: 5,
    })

    const [command] = sandbox.backend.commands
    expect(command).toContain('CLAUDE_CODE_OAUTH_TOKEN=placeholder-not-a-secret')
    expect(command).not.toContain('ANTHROPIC_API_KEY')
  })
})

describe('anthropicEgress', () => {
  it('signs an API key as x-api-key and a subscription token as a bearer token', () => {
    expect(anthropicEgress({ kind: 'api-key', secret: 'k' })).toEqual({
      domain: 'api.anthropic.com',
      headers: { 'x-api-key': 'k' },
    })
    expect(anthropicEgress({ kind: 'subscription', secret: 't' })).toEqual({
      domain: 'api.anthropic.com',
      headers: { authorization: 'Bearer t' },
    })
  })
})

describe('claudeCredentialFromEnv', () => {
  it('uses whichever credential exists, the API key first', () => {
    expect(claudeCredentialFromEnv({ ANTHROPIC_API_KEY: 'k' })).toEqual({
      kind: 'api-key',
      secret: 'k',
    })
    expect(claudeCredentialFromEnv({ CLAUDE_CODE_OAUTH_TOKEN: 't' })).toEqual({
      kind: 'subscription',
      secret: 't',
    })
    expect(
      claudeCredentialFromEnv({ ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't' }).kind,
    ).toBe('subscription')
  })

  it('lets FACTORY_CLAUDE_AUTH pick the API key when both are set', () => {
    const env = { ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't' }
    expect(claudeCredentialFromEnv({ ...env, FACTORY_CLAUDE_AUTH: 'api-key' }).secret).toBe('k')
  })

  it('treats an empty FACTORY_CLAUDE_AUTH as unset', () => {
    expect(() => claudeCredentialFromEnv({ FACTORY_CLAUDE_AUTH: '' })).toThrow(
      /CLAUDE_CODE_OAUTH_TOKEN.*ANTHROPIC_API_KEY/,
    )
    expect(claudeCredentialFromEnv({ ANTHROPIC_API_KEY: 'k', FACTORY_CLAUDE_AUTH: '' })).toEqual({
      kind: 'api-key',
      secret: 'k',
    })
  })

  it('names what is missing instead of picking something else', () => {
    expect(() => claudeCredentialFromEnv({})).toThrow(/CLAUDE_CODE_OAUTH_TOKEN.*ANTHROPIC_API_KEY/)
    expect(() =>
      claudeCredentialFromEnv({ ANTHROPIC_API_KEY: 'k', FACTORY_CLAUDE_AUTH: 'subscription' }),
    ).toThrow(/setup-token/)
    expect(() => claudeCredentialFromEnv({ FACTORY_CLAUDE_AUTH: 'oauth' })).toThrow(
      /api-key or subscription/,
    )
  })
})

describe('claudeCodeHarness plugin', () => {
  const id = '7db0be59-83ce-4961-a568-391f7b5c0327'

  it("loads the role's plugin on a reviewer's run and on a builder's resume", async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: JSON.stringify({ result: 'ok' }) }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const harness = claudeCodeHarness({ kind: 'api-key', secret: 'k' })
    const input = { prompt: 'P', cwd: '/w', timeoutMs: 5 }

    await harness.run(backend, { ...input, role: 'reviewer' })
    expect(sandbox.backend.commands.at(-1)).toContain('--plugin-dir /tmp/factory-plugin-reviewer')
    expect(sandbox.backend.files.has('/tmp/factory-plugin-reviewer/hooks/guard.mjs')).toBe(true)

    await harness.resume?.(backend, id, { ...input, role: 'builder' })
    expect(sandbox.backend.commands.at(-1)).toContain('--plugin-dir /tmp/factory-plugin-builder')
    expect(sandbox.backend.commands.at(-1)).toContain(`--resume ${id}`)
  })

  it('leaves a files-only pass the read tools and no shell, never the permission bypass', async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: JSON.stringify({ result: 'ok' }) }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const harness = claudeCodeHarness({ kind: 'api-key', secret: 'k' })
    await harness.run(backend, {
      prompt: 'P',
      cwd: '/w',
      timeoutMs: 5,
      readFilesOnly: true,
      readDirs: ['/tmp/pull-request', '/work/checkout'],
    })
    const command = sandbox.backend.commands.at(-1)!
    expect(command).toContain('--tools Read,Grep,Glob --allowedTools Read,Grep,Glob')
    expect(command).toContain('--add-dir /tmp/pull-request --add-dir /work/checkout')
    await expect(
      harness.run(backend, {
        prompt: 'P',
        cwd: '/w',
        timeoutMs: 5,
        readFilesOnly: true,
        readDirs: ['/x; id'],
      }),
    ).rejects.toThrow('plain path')
    expect(command).not.toContain('--dangerously-skip-permissions')
  })

  it('resumes an ask turn in plan mode, with no bypass, the prompt by file', async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: JSON.stringify({ result: 'ok' }) }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const harness = claudeCodeHarness({ kind: 'api-key', secret: 'k' })

    await harness.resume?.(backend, id, { prompt: 'P', cwd: '/w', timeoutMs: 5, ask: true })
    const command = sandbox.backend.commands.at(-1)!
    expect(command).toContain('--permission-mode plan')
    expect(command).not.toContain('--dangerously-skip-permissions')
    expect(command).toContain(`--resume ${id}`)
    expect(command).toContain('< /tmp/factory-prompt.md')
    expect(sandbox.backend.files.get('/tmp/factory-prompt.md')).toBe('P')
  })

  it('loads no plugin for a pass with no role', async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: JSON.stringify({ result: 'ok' }) }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    await claudeCodeHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
      prompt: 'P',
      cwd: '/w',
      timeoutMs: 5,
    })
    expect(sandbox.backend.commands.at(-1)).not.toContain('--plugin-dir')
  })
})

describe('claudeCodeHarness resume and quota', () => {
  const id = '7db0be59-83ce-4961-a568-391f7b5c0327'

  it('resumes the same session and refuses an id that is not a UUID', async () => {
    const sandbox = new FakeSandbox(() => ({
      stdout: JSON.stringify({ result: 'ok', session_id: id }),
    }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const harness = claudeCodeHarness({ kind: 'api-key', secret: 'k' })
    const input = { prompt: 'P', cwd: '/w', timeoutMs: 5 }

    const first = await harness.run(backend, input)
    await harness.resume?.(backend, first.sessionId!, input)

    expect(first.sessionId).toBe(id)
    expect(sandbox.backend.commands.at(-1)).toContain(`--resume ${id}`)
    await expect(harness.resume?.(backend, '$(reboot)', input)).rejects.toThrow(/UUID/)
  })

  const failed = (result: string, status?: number | null) =>
    JSON.stringify({ type: 'result', is_error: true, result, api_error_status: status })

  it('reads a quota stop from the API status, with its reset from the words', () => {
    const result = parseClaudeResult(1, failed("You've hit your limit · resets 3pm", 429), '')
    expect(result.quota).toMatchObject({ resetsAt: '3pm' })
    expect(providerRefusal(result)).toBe('quota')
  })

  it.each([
    [429, 'quota'],
    [402, 'quota'],
    [401, 'unauthorized'],
    [500, 'transient'],
    [529, 'transient'],
    [503, 'transient'],
  ] as const)('reads API status %i as a refusal of the provider: %s (#1045)', (status, refusal) => {
    expect(providerRefusal(parseClaudeResult(1, failed('API Error', status), ''))).toBe(refusal)
  })

  it.each([
    ["You've hit your limit · resets 3pm", null],
    ['context limit reached', null],
    ['rate limited by the test server', undefined],
    ['Invalid API key', 400],
  ])('reads no refusal from words alone: %s (#1045)', (words, status) => {
    const result = parseClaudeResult(1, failed(words, status), '')
    expect(result.ok).toBe(false)
    expect(providerRefusal(result)).toBeUndefined()
    expect(result).not.toHaveProperty('quota')
  })

  it('logs a limit text with no API status as an event of its own, and still reads no refusal (#1063)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = parseClaudeResult(1, failed("You've hit your limit · resets 3pm", null), '')
      expect(providerRefusal(result)).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
        event: 'claude_limit_without_status',
        exitCode: 1,
        text: "You've hit your limit · resets 3pm",
      })
    } finally {
      warn.mockRestore()
    }
  })

  it.each([
    ["You've hit your limit · resets 3pm", 429, 1],
    ['context limit reached', null, 1],
    ["You've hit your limit", undefined, 0],
  ])('logs no limit event for %s with status %s, exit %i (#1063)', (words, status, exitCode) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const stdout =
        exitCode === 0
          ? JSON.stringify({ type: 'result', is_error: false, result: words })
          : failed(words, status)
      parseClaudeResult(exitCode, stdout, '')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('reads no refusal in a finished pass, whatever its status', () => {
    const result = parseClaudeResult(
      0,
      JSON.stringify({ type: 'result', is_error: false, result: 'ok', api_error_status: 429 }),
      '',
    )
    expect(providerRefusal(result)).toBeUndefined()
  })

  it('reads a process killed with no result as transient, and any other exit with none as nothing', () => {
    expect(parseClaudeResult(137, '', 'Killed')).toMatchObject({ ok: false, transient: true })
    expect(providerRefusal(parseClaudeResult(1, '', 'usage limit reached'))).toBeUndefined()
  })

  it('marks a pass cut at its limit as timed out, apart from what the provider said', () => {
    const result = parseClaudeResult(124, '', 'socket hang up')
    expect(result).toMatchObject({ ok: false, timedOut: true })
    expect(providerRefusal(result)).toBeUndefined()
  })
})

describe('a pass cut at its time limit', () => {
  it('is marked timed out when claude exits 124 without a result', () => {
    expect(parseClaudeResult(124, '', 'timed out after 2700000 ms')).toMatchObject({
      ok: false,
      timedOut: true,
    })
  })
  it('is not marked for another failure', () => {
    expect(parseClaudeResult(1, '', 'boom').timedOut).toBeUndefined()
  })
  // A watched run (`stream-json`) cut before its `result` line still says what each message used (#1796).
  const assistant = (id: string, model: string, usage: object) =>
    JSON.stringify({ type: 'assistant', message: { id, model, usage }, session_id: 's' })
  const stream = (model: string) =>
    [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' }),
      // Claude Code prints a message once for each of its blocks, with the same usage.
      ...[1, 2].map(() =>
        assistant('msg_1', model, {
          input_tokens: 1000,
          cache_creation_input_tokens: 2000,
          cache_read_input_tokens: 10_000,
          output_tokens: 500,
        }),
      ),
      JSON.stringify({ type: 'user', message: { content: [] } }),
      assistant('msg_2', model, {
        input_tokens: 10,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 20_000,
        output_tokens: 1000,
      }),
    ].join('\n')

  it('estimates the cost of a pass cut at its limit from the usage its stream reported', () => {
    const out = stream('claude-sonnet-5-5')
    const result = parseClaudeResult(124, resultLine(out), '')
    expect(result).toMatchObject({
      ok: false,
      timedOut: true,
      tokensIn: 33_010,
      tokensOut: 1500,
      cacheReadTokens: 30_000,
      cacheCreationTokens: 2000,
      model: 'claude-sonnet-5-5',
      costEstimated: true,
    })
    // Sonnet 5.5: input 2, cache write 2.5, cache read 0.1 and output 10 dollars per million tokens.
    expect(result.costUsd).toBeCloseTo(0.013 + 0.01202, 10)
  })

  it('records tokens but no cost for a model with no rate', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = parseClaudeResult(124, resultLine(stream('claude-unpriced-1796')), '')
    expect(result).toMatchObject({ timedOut: true, tokensIn: 33_010, tokensOut: 1500 })
    expect(result).not.toHaveProperty('costUsd')
    expect(result).not.toHaveProperty('costEstimated')
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('keeps the cost a result line reports, not an estimate', () => {
    const out = [
      stream('claude-sonnet-5-5'),
      JSON.stringify({ type: 'result', is_error: false, result: 'done', total_cost_usd: 0.5 }),
    ].join('\n')
    const result = parseClaudeResult(124, resultLine(out), '')
    expect(result).toMatchObject({ ok: true, costUsd: 0.5 })
    expect(result).not.toHaveProperty('costEstimated')
  })
})

describe('buildPrompt', () => {
  it('never asks the builder for KNOWLEDGE_GAP lines, with or without a knowledge base', () => {
    const input = { repo: 'o/r', issueNumber: 7, title: 'T', body: 'B', branch: 'factory/7' }
    expect(buildPrompt(input)).not.toContain('KNOWLEDGE_GAP')
    const withBase = buildPrompt({ ...input, knowledgeDir: '/tmp/knowledge' })
    expect(withBase).not.toContain('KNOWLEDGE_GAP')
    expect(withBase).toContain('LEARNED:')
  })

  it('names the branch and the issue, and forbids the agent from pushing', () => {
    const prompt = buildPrompt({
      repo: 'o/r',
      issueNumber: 7,
      title: 'Add truncate',
      body: 'Do the thing.',
      branch: 'factory/7',
    })
    expect(prompt).toContain('factory/7')
    expect(prompt).toContain('Add truncate (#7)')
    expect(prompt).toContain('Do the thing.')
    expect(prompt).toMatch(/Do not run git commit, git push/)
  })

  it('names the commands the factory runs on the commit, so the agent runs them before it finishes', () => {
    const prompt = buildPrompt({
      repo: 'o/r',
      issueNumber: 1,
      title: 't',
      body: 'b',
      branch: 'x',
      checks: [
        { name: 'tests', command: 'pnpm test' },
        { name: 'check', command: 'pnpm check' },
      ],
    })
    expect(prompt).toContain(
      '- The factory runs these checks on your commit after your pass, and sends the work back when one fails:\n  - `pnpm test`\n  - `pnpm check`',
    )
    expect(prompt).toContain('Do not run them yourself')
    expect(prompt).toContain('run the generator, and the build it needs')
  })

  it('asks for the tests that cover the change, not the whole suite the checks say not to run (#1845)', () => {
    const prompt = buildPrompt({
      repo: 'o/r',
      issueNumber: 1,
      title: 't',
      body: 'b',
      branch: 'x',
      checks: [{ name: 'tests', command: 'pnpm test' }],
    })
    expect(prompt).not.toContain("run the project's tests")
    expect(prompt).toContain(
      '- Add or update tests for the behavior you change, and run the tests that cover it until they pass.',
    )
  })

  it('names no commands when the factory has none to run', () => {
    const prompt = buildPrompt({ repo: 'o/r', issueNumber: 1, title: 't', body: 'b', branch: 'x' })
    expect(prompt).not.toContain('The factory runs these checks')
  })

  it('gives the owner answers to the readiness questions right after the issue', () => {
    const prompt = buildPrompt({
      repo: 'o/r',
      issueNumber: 1,
      title: 't',
      body: 'the body',
      branch: 'x',
      clarifications: [{ question: 'Which page?', answer: 'The invoice page.', by: 'paulo' }],
    })
    expect(prompt).toContain(
      'the body\n\nBefore any work started, the factory asked about this issue, and the answers are part of it:\n\nQuestion: Which page?\n\nAnswer, from paulo: The invoice page.\n',
    )
  })

  it('says nothing of readiness questions when none was answered', () => {
    for (const clarifications of [undefined, []]) {
      const prompt = buildPrompt({
        repo: 'o/r',
        issueNumber: 1,
        title: 't',
        body: 'b',
        branch: 'x',
        clarifications,
      })
      expect(prompt).not.toContain('Before any work started')
    }
  })

  it('lets the agent ask by default, with a QUESTION: line', () => {
    const prompt = buildPrompt({ repo: 'o/r', issueNumber: 1, title: 't', body: 'b', branch: 'x' })
    expect(prompt).toContain('QUESTION:')
    expect(prompt).toContain('rule or fact')
    expect(prompt).toContain('what each answer will change')
    expect(prompt).toContain('No answer can grant an exception')
    expect(prompt).toContain('leave to a person')
    expect(prompt).not.toContain('Nobody is there to answer')
  })

  it('tells the agent to decide and say what it assumed when nobody is there to answer', () => {
    const prompt = buildPrompt({
      repo: 'o/r',
      issueNumber: 1,
      title: 't',
      body: 'b',
      branch: 'x',
      askQuestions: false,
    })
    expect(prompt).toContain('Nobody is there to answer a question, so do not ask one')
    expect(prompt).toContain('say in your final message what you assumed')
    expect(prompt).not.toContain('QUESTION:')
    expect(prompt).not.toContain('ask whether to proceed')
  })

  it('gives only an owner request precedence over conflicting issue requirements', () => {
    const input = {
      repo: 'o/r',
      issueNumber: 1,
      title: 'Sentinel',
      body: 'Use assert.equal(1, 2).',
      branch: 'x',
      feedback: 'Use assert.notEqual(1, 2).',
    }
    const prompt = buildPrompt({ ...input, ownerChange: true })
    expect(prompt).toContain(input.feedback)
    expect(prompt).toContain("owner's request takes precedence")
    for (const feedbackFrom of ['checks', 'coordinator'] as const) {
      const automatic = buildPrompt({ ...input, feedbackFrom, ownerChange: true })
      expect(automatic).toContain(input.feedback)
      expect(automatic).not.toContain("owner's request takes precedence")
    }
  })

  it('applies the owner correction over the original issue while keeping verification', () => {
    const input = {
      repo: 'o/r',
      issueNumber: 121,
      title: 'Release sentinel',
      body: 'Intentionally fail with assert.equal(1, 2).',
      branch: 'factory/121',
      feedback: 'Use assert.notEqual(1, 2) and keep the test enabled.',
    }
    const prompt = buildPrompt({ ...input, ownerChange: true })
    expect(prompt).toContain(input.feedback)
    expect(prompt).toContain('supersedes conflicting requirements')
    expect(prompt).toContain('verification checks in force')
    expect(buildPrompt(input)).not.toContain('supersedes conflicting requirements')
    expect(buildPrompt({ ...input, feedbackFrom: 'checks' })).not.toContain(
      'supersedes conflicting requirements',
    )
  })

  it('says the repository checks, not a person, sent the work back when they did', () => {
    const base = { repo: 'o/r', issueNumber: 1, title: 't', body: 'b', branch: 'x' }
    const fromChecks = buildPrompt({ ...base, feedback: 'CI failed', feedbackFrom: 'checks' })
    expect(fromChecks).toContain(
      "The repository's required checks failed on your earlier pull request",
    )
    expect(fromChecks).toContain('CI failed')
    expect(fromChecks).not.toContain('A person reviewed')
    expect(buildPrompt({ ...base, feedback: 'rename' })).toContain('A person reviewed')
  })

  it('says the earlier branch is gone, and not that it holds the work, when the run starts over', () => {
    const base = { repo: 'o/r', issueNumber: 1, title: 't', body: 'b', branch: 'x' }
    const startsOver = buildPrompt({ ...base, feedback: 'rename', startsOver: true })
    expect(startsOver).toContain('rename')
    expect(startsOver).toContain('The branch of that run no longer exists')
    expect(startsOver).not.toContain('The branch already holds your earlier work')
    expect(startsOver).not.toContain('pull request')
    expect(buildPrompt({ ...base, feedback: 'rename' })).toContain(
      'The branch already holds your earlier work',
    )
    expect(buildPrompt({ ...base, startsOver: true })).not.toContain('no longer exists')
    const checks = buildPrompt({
      ...base,
      feedback: 'CI',
      feedbackFrom: 'checks',
      startsOver: true,
    })
    expect(checks).toContain("The repository's required checks failed on what an earlier run")
    expect(checks).not.toContain('A person')
  })

  it('says when the issue has no description', () => {
    const prompt = buildPrompt({ repo: 'o/r', issueNumber: 1, title: 't', body: '', branch: 'b' })
    expect(prompt).toContain('the issue has no description')
  })
})

describe('claudeCodeHarness model and effort', () => {
  const run = async (options: { model?: string; effort?: string }, resume = false) => {
    const sandbox = new FakeSandbox(() => ({
      stdout: JSON.stringify({ is_error: false, result: 'ok' }),
    }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const harness = claudeCodeHarness({ kind: 'subscription', secret: 't' }, options)
    const input = { prompt: 'P', cwd: '/work', timeoutMs: 5 }
    if (resume) await harness.resume!(backend, '11111111-1111-4111-8111-111111111111', input)
    else await harness.run(backend, input)
    return sandbox.backend.commands.at(-1)!
  }

  it('tells the agent which model and how much effort, when it was chosen', async () => {
    const command = await run({ model: 'opus', effort: 'high' })
    expect(command).toContain('--dangerously-skip-permissions --model opus --effort high <')
  })

  it('tells it the same when it picks a session back up', async () => {
    const command = await run({ model: 'opus', effort: 'high' }, true)
    expect(command).toContain(
      '--model opus --effort high --resume 11111111-1111-4111-8111-111111111111',
    )
  })

  it('says nothing about either when none was chosen, so the agent uses its own default', async () => {
    const command = await run({})
    expect(command).not.toContain('--model')
    expect(command).not.toContain('--effort')
    expect(await run({ model: 'sonnet' })).not.toContain('--effort')
  })

  it('refuses a name a shell would read, instead of putting it in the command', async () => {
    expect(() =>
      claudeCodeHarness({ kind: 'api-key', secret: 'k' }, { model: 'x; rm -rf /' }),
    ).toThrow(/not a plain name/)
    expect(() => claudeCodeHarness({ kind: 'api-key', secret: 'k' }, { effort: '$(id)' })).toThrow(
      /not a plain name/,
    )
  })
})

describe('a watched Claude run', () => {
  const stream = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Reading.' }] },
    }),
    JSON.stringify({ type: 'result', is_error: false, result: 'done', total_cost_usd: 0.2 }),
  ].join('\n')

  it('streams JSON events and hands each step over, with the same result as an unwatched run', async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: stream }), { streaming: true })
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const seen: AgentEvent[] = []

    const result = await claudeCodeHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
      prompt: 'P',
      cwd: '/work',
      timeoutMs: 5,
      onEvent: (event) => seen.push(event),
    })

    expect(result).toEqual({ ok: true, summary: 'done', costUsd: 0.2 })
    expect(seen).toEqual([
      { kind: 'message', content: 'Reading.' },
      { kind: 'cost', content: '$0.2000' },
    ])
    expect(sandbox.backend.commands[0]).toContain('--output-format stream-json --verbose')
  })

  it('prints one JSON document when nobody listens, or the sandbox cannot stream', async () => {
    for (const [streaming, onEvent] of [
      [true, undefined],
      [false, () => {}],
    ] as const) {
      const sandbox = new FakeSandbox(() => ({ stdout: '{"result":"x"}' }), { streaming })
      const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
      await claudeCodeHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
        prompt: 'P',
        cwd: '/work',
        timeoutMs: 5,
        ...(onEvent ? { onEvent } : {}),
      })
      expect(sandbox.backend.commands[0]).toContain('--output-format json ')
    }
  })
})

describe('resultLine', () => {
  it('finds the result whatever order its keys come in, as Claude Code 2.1.319 prints them', () => {
    const result =
      '{"duration_api_ms":1995,"stop_reason":"end_turn","session_id":"s","total_cost_usd":0.1,"type":"result","is_error":false,"result":"ok"}'
    expect(resultLine(`{"type":"system"}\n${result}\n`)).toBe(result)
    expect(parseClaudeResult(0, resultLine(`{"type":"system"}\n${result}`), '')).toMatchObject({
      ok: true,
      summary: 'ok',
    })
  })

  it('takes the last result of a stream, and the whole output otherwise', () => {
    expect(resultLine('{"type":"x"}\n{"type":"result","n":1}\n{"type":"result","n":2}\n')).toBe(
      '{"type":"result","n":2}',
    )
    expect(resultLine('{"result":"x"}')).toBe('{"result":"x"}')
    expect(resultLine('boom')).toBe('boom')
  })
})

describe('installFailureRule', () => {
  it('says nothing when the install passed or did not run', () => {
    expect(installFailureRule(undefined)).toBe('')
  })

  it('tells the builder the install failed, with its last lines', () => {
    const rule = installFailureRule({
      command: 'pnpm install',
      output: 'a\nENOTFOUND biome',
      timedOut: false,
    })
    expect(rule).toContain('`pnpm install`')
    expect(rule).toContain('failed')
    expect(rule).toContain('ENOTFOUND biome')
  })

  it('reaches the builder prompt', () => {
    const prompt = buildPrompt({
      repo: 'o/r',
      issueNumber: 1,
      title: 't',
      body: 'b',
      branch: 'factory/1',
      installFailed: { command: 'pnpm install', output: 'boom', timedOut: true },
    })
    expect(prompt).toContain('ran out of time')
    expect(prompt).toContain('boom')
  })
})

describe('session folders', () => {
  it('are the ones of each CLI and never hold the Codex login', async () => {
    const { CODEX_SESSION_FOLDER } = await import('./harness-codex')
    const { CLAUDE_SESSION_FOLDER } = await import('./harness-claude')
    expect(CLAUDE_SESSION_FOLDER).toBe('.claude/projects')
    expect(CODEX_SESSION_FOLDER).toBe('.codex/sessions')
    const login = '.codex/auth.json'
    for (const folder of [CLAUDE_SESSION_FOLDER, CODEX_SESSION_FOLDER]) {
      expect(login === folder || login.startsWith(`${folder}/`)).toBe(false)
    }
  })

  it('are declared by the harnesses', async () => {
    expect(claudeCodeHarness({ kind: 'api-key', secret: 'x' }).sessionFolder).toBe(
      '.claude/projects',
    )
  })
})

describe('cancelling a watched Claude pass', () => {
  const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' })

  it('ends the process, keeps the session id it saw and is not ok', async () => {
    let pass: ActivePass | undefined
    const sandbox = new FakeSandbox(
      (command) => {
        if (!command.includes('stream-json')) return undefined
        void pass?.cancel?.()
        return { stdout: init, exitCode: 143 }
      },
      { streaming: true },
    )
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const result = await claudeCodeHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
      prompt: 'P',
      cwd: '/work',
      timeoutMs: 5,
      onEvent: () => {},
      live: { attach: (p) => (pass = p) },
    })
    expect(result).toEqual({ ok: false, summary: 'Stopped.', sessionId: 'sess-1' })
    expect(sandbox.backend.commands.some((c) => c.includes("pkill -f '[c]laude -p'"))).toBe(true)
  })

  it('says a later send found the pass over', async () => {
    let pass: ActivePass | undefined
    const sandbox = new FakeSandbox(() => ({ stdout: init }), { streaming: true })
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    await claudeCodeHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
      prompt: 'P',
      cwd: '/work',
      timeoutMs: 5,
      onEvent: () => {},
      live: { attach: (p) => (pass = p) },
    })
    await pass!.cancel?.()
    expect(await pass!.send('late')).toBe('ended')
  })
})

describe('the inbox of a watched Claude pass', () => {
  const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' })
  const said = (text: string) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  const result = (text: string) =>
    JSON.stringify({ type: 'result', is_error: false, result: text, total_cost_usd: 0.2 })

  afterEach(() => {
    vi.useRealTimers()
  })

  function start(script: ClaudeScript) {
    let pass: ActivePass | undefined
    const backend = new ClaudeStreamBackend(() => undefined, script)
    const done = claudeCodeHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
      prompt: 'first',
      cwd: '/work',
      timeoutMs: 5,
      onEvent: () => {},
      live: { attach: (p) => (pass = p) },
    })
    return { backend, done, pass: () => pass! }
  }

  it('closes once two lines read while Claude worked got one result between them (#772)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let answered = false
    const run = start(async (claude) => {
      claude.print(init)
      await claude.read(2)
      claude.print(said('Did both.'))
      claude.print(result('Did both.'))
      answered = true
    })
    await vi.waitFor(() => expect(run.pass()).toBeDefined())
    expect(await run.pass().send('second')).toBe('delivered')
    await vi.waitFor(() => expect(answered).toBe(true))
    await vi.advanceTimersByTimeAsync(RESULT_QUIET_MS)
    expect(await run.done).toMatchObject({ ok: true, summary: 'Did both.', costUsd: 0.2 })
    expect(await run.pass().send('late')).toBe('ended')
  })

  it('waits for the second result while Claude still works after the first', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let step = 0
    let next!: () => void
    const run = start(async (claude) => {
      claude.print(init)
      await claude.read(2)
      claude.print(result('first done'))
      step = 1
      await new Promise<void>((go) => (next = go))
      claude.print(said('Now the second.'))
      claude.print(result('second done'))
    })
    await vi.waitFor(() => expect(run.pass()).toBeDefined())
    await run.pass().send('second')
    await vi.waitFor(() => expect(step).toBe(1))
    // Claude prints again before the quiet window ends, so the input stays open for its next result.
    next()
    await vi.advanceTimersByTimeAsync(RESULT_QUIET_MS * 2)
    expect(await run.done).toMatchObject({ ok: true, summary: 'second done' })
  })

  it('keeps the input open for a line on its way when a result comes, and closes on its result', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let release!: () => void
    const run = start(async (claude) => {
      claude.print(init)
      await claude.read(2)
      claude.print(result('first'))
      await claude.read(3)
      claude.print(result('third'))
    })
    await vi.waitFor(() => expect(run.pass()).toBeDefined())
    await run.pass().send('second')
    const slow = new Promise<void>((go) => (release = go))
    const upload = run.backend.uploadFile.bind(run.backend)
    run.backend.uploadFile = async (path, content) => {
      if (String(content).includes('third')) await slow
      return upload(path, content)
    }
    const third = run.pass().send('third')
    release()
    expect(await third).toBe('delivered')
    await vi.advanceTimersByTimeAsync(RESULT_QUIET_MS)
    expect(await run.done).toMatchObject({ ok: true, summary: 'third' })
  })

  it('says ended, not delivered, for a line written while the pass ended', async () => {
    let release!: () => void
    const run = start(async (claude) => {
      claude.print(init)
      claude.print(result('done'))
    })
    await vi.waitFor(() => expect(run.pass()).toBeDefined())
    const slow = new Promise<void>((go) => (release = go))
    const upload = run.backend.uploadFile.bind(run.backend)
    run.backend.uploadFile = async (path, content) => {
      await slow
      return upload(path, content)
    }
    // The prompt's result closed the input before this line could be written.
    await run.done
    const late = run.pass().send('too late')
    release()
    expect(await late).toBe('ended')
  })
})

it('installs x for the builder and clears it before a disabled resume', async () => {
  const sandbox = new FakeSandbox((command) =>
    command.includes('factory-prompt.md') ? { stdout: '{}' } : undefined,
  )
  const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
  const harness = claudeCodeHarness({ kind: 'api-key', secret: 'k' })
  const input = { prompt: 'P', cwd: '/w', timeoutMs: 5, role: 'builder' as const }
  const manifest = '---\nname: x\ndescription: Write a migration\n---\nRead the schema.'
  const checkout = bundles(
    { '.agents/skills/x/SKILL.md': manifest },
    'checkout:o/r',
    'abc',
    false,
    true,
  )
  const config = emptyConfig()
  const selected = () => selectSkills(config, 'o/r', 'builder', checkout)
  await harness.run(backend, { ...input, skills: selected() })
  expect(sandbox.backend.commands.at(-1)).toContain(
    '--setting-sources user --plugin-dir /tmp/factory-plugin-builder',
  )
  expect(sandbox.backend.files.get('/tmp/factory-plugin-builder/skills/x/SKILL.md')).toBe(manifest)
  expect(sandbox.backend.files.has('/tmp/factory-plugin-builder/hooks/guard.mjs')).toBe(true)
  config.assignments['o/r'] = { [checkout[0].id]: [] }
  const start = sandbox.backend.commands.length
  const uploaded = vi.spyOn(backend, 'uploadFile')
  await harness.resume!(backend, '7db0be59-83ce-4961-a568-391f7b5c0327', {
    ...input,
    skills: selected(),
  })
  expect(sandbox.backend.commands[start]).toContain('rm -rf')
  expect(uploaded.mock.calls.some(([path]) => path.endsWith('/x/SKILL.md'))).toBe(false)
  expect(sandbox.backend.commands.at(-1)).toContain(
    '--setting-sources user --plugin-dir /tmp/factory-plugin-builder',
  )
})

describe.each([
  ['claude', '@anthropic-ai/claude-code', claudeCodeHarness({ kind: 'api-key', secret: 'k' })],
  ['codex', '@openai/codex', codexHarness({ kind: 'api-key', secret: 'k' })],
  ['lpzcode', 'lpzcode', loopcodeHarness({ kind: 'openrouter', secret: 'k' })],
] as const)('%s installation across skill passes', (bin, pkg, harness) => {
  const id = (bin === 'lpzcode' ? 'exec-' : '') + '019a0000-0000-7000-8000-000000000001'
  const input = { prompt: 'P', cwd: '/work', timeoutMs: 5, skills: [] }
  function fixture(executable = true) {
    const home = mkdtempSync(join(tmpdir(), 'cli-reuse-'))
    const launcher = join(home, '.local/bin', bin)
    const payload = join(home, '.local/lib/node_modules', pkg, 'entry')
    const install = () => {
      mkdirSync(dirname(launcher), { recursive: true })
      mkdirSync(dirname(payload), { recursive: true })
      writeFileSync(payload, 'pinned package')
      writeFileSync(
        launcher,
        executable ? '#!/bin/sh\necho dispatched\nexit 126\n' : '#!/missing/interpreter\n',
        { mode: 0o755 },
      )
    }
    let changeOnLaunch = false
    let dispatched = 0
    let failed = false
    const backend = new FakeBackend((command) => {
      if (command.includes('npm i -g')) {
        if (failed) return { exitCode: 1, stdout: 'install failed' }
        install()
        return {}
      }
      if (command.includes('--version')) return {}
      if (command.includes('.local/bin/' + bin) && command.includes('factory-prompt.md')) {
        if (changeOnLaunch) writeFileSync(launcher, 'changed during dispatch')
        // Exercise the whole launch command against the installed stand-in.
        const shell = command
          .replace("cd '/work'", 'cd "$HOME"')
          .replace('/tmp/factory-prompt.md', '/dev/null')
          .replaceAll('/tmp/factory-dispatch-', home + '/dispatch-')
        const result = spawnSync('sh', ['-c', shell], {
          cwd: home,
          env: { HOME: home, PATH: process.env.PATH },
          encoding: 'utf8',
        })
        if (result.stdout.includes('dispatched')) dispatched++
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 }
      }
      if (command.includes('sha256sum')) {
        return {
          stdout: execFileSync('sh', ['-c', command], {
            cwd: home,
            env: { HOME: home, PATH: process.env.PATH },
            encoding: 'utf8',
          }),
        }
      }
      return {}
    })
    return {
      home,
      backend,
      launcher,
      payload,
      install,
      fail: () => {
        failed = true
      },
      changeOnLaunch: () => {
        changeOnLaunch = true
      },
      count: () => dispatched,
    }
  }

  it.each([false, true])(
    'confirms a failed resume only if the CLI started (executable %s)',
    async (executable) => {
      const f = fixture(executable)
      try {
        const onSkillsInstalled = vi.fn()
        const result = await harness.resume!(f.backend, id, { ...input, onSkillsInstalled })
        expect(result.ok).toBe(false)
        expect(f.count()).toBe(executable ? 1 : 0)
        expect(onSkillsInstalled).toHaveBeenCalledTimes(f.count())
      } finally {
        rmSync(f.home, { recursive: true, force: true })
      }
    },
  )

  it.each(['launcher', 'payload'] as const)(
    'refuses a changed %s before a disabled resume',
    async (file) => {
      const f = fixture()
      try {
        await harness.prepare!(f.backend)
        await harness.run(f.backend, input)
        expect(f.count()).toBe(1)
        writeFileSync(f[file], 'changed by the previous pass')
        const onSkillsInstalled = vi.fn()
        await expect(
          harness.resume!(f.backend, id, { ...input, onSkillsInstalled }),
        ).rejects.toThrow(/changed/)
        expect(onSkillsInstalled).not.toHaveBeenCalled()
        expect(f.count()).toBe(1)
      } finally {
        rmSync(f.home, { recursive: true, force: true })
      }
    },
  )

  it('checks again in the launch command if the executable changed after setup', async () => {
    const f = fixture()
    try {
      await harness.prepare!(f.backend)
      f.changeOnLaunch()
      const onSkillsInstalled = vi.fn()
      const result = await harness.run(f.backend, { ...input, onSkillsInstalled })
      expect(onSkillsInstalled).not.toHaveBeenCalled()
      expect(f.count()).toBe(0)
      expect(result.ok).toBe(false)
    } finally {
      rmSync(f.home, { recursive: true, force: true })
    }
  })

  it('never probes a surviving executable when a restored installation fails', async () => {
    const f = fixture()
    try {
      f.install()
      f.fail()
      await expect(harness.prepare!(f.backend)).rejects.toThrow(/did not install/)
      expect(f.backend.commands.some((c) => c.includes('--version'))).toBe(false)
    } finally {
      rmSync(f.home, { recursive: true, force: true })
    }
  })

  it.each(['', 'truncated'])(
    'refuses an unverifiable installation (%j) before dispatch',
    async (stdout) => {
      const backend = new FakeBackend((command) =>
        command.includes('sha256sum') ? { stdout } : {},
      )
      const onSkillsInstalled = vi.fn()
      await expect(harness.resume!(backend, id, { ...input, onSkillsInstalled })).rejects.toThrow(
        /cannot be verified/,
      )
      expect(onSkillsInstalled).not.toHaveBeenCalled()
      expect(backend.commands.some((command) => command.includes('factory-prompt.md'))).toBe(false)
    },
  )

  it('requires a fresh install on a renewed backend without a trusted baseline', async () => {
    const f = fixture()
    try {
      f.install()
      f.fail()
      await expect(harness.resume!(f.backend, id, input)).rejects.toThrow(/did not install/)
      expect(f.count()).toBe(0)
    } finally {
      rmSync(f.home, { recursive: true, force: true })
    }
  })
})

it('cleans the restored launcher and package before npm and keeps user binaries out of the installer path', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cli-restore-'))
  try {
    const bin = join(home, '.local/bin')
    const pkg = join(home, '.local/lib/node_modules/@openai/codex')
    mkdirSync(bin, { recursive: true })
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(bin, 'codex'), 'previous launcher')
    writeFileSync(join(pkg, 'file'), 'previous package')
    const backend = new FakeBackend((command) => {
      if (!command.includes('npm i -g')) return {}
      // Exercise the actual cleanup and environment, stopping at a stand-in for npm.
      const probe = command.replace(/npm i -g.*/, `/bin/sh -c 'echo "$PATH"; exit 23'`)
      const result = spawnSync('sh', ['-c', probe], {
        cwd: home,
        env: { HOME: home, PATH: bin + ':/usr/bin:/bin' },
        encoding: 'utf8',
      })
      expect(result.stdout.split(':')).not.toContain(bin)
      expect(result.status).toBe(23)
      return { exitCode: 23 }
    })
    await expect(codexHarness({ kind: 'api-key', secret: 'k' }).prepare!(backend)).rejects.toThrow(
      /did not install/,
    )
    expect(existsSync(join(bin, 'codex'))).toBe(false)
    expect(existsSync(pkg)).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it.each([false, true])(
  'confirms streamed dispatch once and hides its marker from the transcript (throw %s)',
  async (throws) => {
    const backend = new StreamingFakeBackend(() => ({}))
    const onSkillsInstalled = vi.fn()
    const read = vi.fn(() => [])
    backend.executeStreaming = async (command, opts) => {
      expect(onSkillsInstalled).not.toHaveBeenCalled()
      const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
      for (const line of result.stdout.trim().split('\n')) opts.onStdoutLine(line)
      expect(onSkillsInstalled).toHaveBeenCalledOnce()
      if (throws) throw Error('lost stream')
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.status ?? 1,
        timedOut: false,
      }
    }
    const result = executeAgent(
      backend,
      'true && ',
      'echo answer',
      { prompt: 'P', cwd: '/work', timeoutMs: 5, skills: [], onSkillsInstalled, onEvent: vi.fn() },
      read,
      false,
    )
    if (throws) await expect(result).rejects.toThrow('lost stream')
    else expect((await result).stdout).toBe('answer\n')
    expect(read.mock.calls).toEqual([['answer']])
    expect(onSkillsInstalled).toHaveBeenCalledOnce()
  },
)

it.each([false, true])(
  'recovers only confirmed dispatch after losing command output (launched %s)',
  async (launched) => {
    const onSkillsInstalled = vi.fn()
    const backend = new FakeBackend((command) => {
      const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
      if (!command.startsWith('/bin/rmdir')) throw Error('lost output')
      return { stdout: result.stdout, exitCode: result.status ?? 1 }
    })
    await expect(
      executeAgent(
        backend,
        launched ? 'true && ' : 'false && ',
        "/bin/sh -c 'exit 1'",
        { prompt: 'P', cwd: '/work', timeoutMs: 5, skills: [], onSkillsInstalled },
        () => [],
        false,
      ),
    ).rejects.toThrow('lost output')
    expect(onSkillsInstalled).toHaveBeenCalledTimes(launched ? 1 : 0)
  },
)

describe.each([false, true])('agent exec confirmation (streaming %s)', (streaming) => {
  it.each([
    ['missing', './absent', false, 127],
    ['not executable', './denied', false, 126],
    ['missing interpreter', './broken', false, 127],
    ['agent returned 126', "/bin/sh -c 'exit 126'", true, 126],
    ['agent returned 127', "/bin/sh -c 'exit 127'", true, 127],
  ] as const)('%s', async (_reason, launch, started, status) => {
    const cwd = mkdtempSync(join(tmpdir(), 'agent-exec-'))
    try {
      writeFileSync(join(cwd, 'denied'), 'not executable', { mode: 0o600 })
      writeFileSync(join(cwd, 'broken'), '#!/missing/interpreter\n', { mode: 0o755 })
      const Backend = streaming ? StreamingFakeBackend : FakeBackend
      const backend = new Backend((command) => {
        const result = spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8' })
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 }
      })
      const onSkillsInstalled = vi.fn()
      const result = await executeAgent(
        backend,
        'true && ',
        launch,
        { prompt: '', cwd, timeoutMs: 5000, skills: [], onSkillsInstalled },
        () => [],
        false,
      )
      expect(result.exitCode).toBe(status)
      expect(onSkillsInstalled).toHaveBeenCalledTimes(started ? 1 : 0)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
