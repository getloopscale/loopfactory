import { bundles } from './skill-source'
import { emptyConfig, selectSkills } from './skill-catalog'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { retryableFailure } from '../../shared/panel'

import { codexAccount, saveCodexLogin } from './codex-auth'
import { engineModels } from './engine-models'
import { FakeSandbox } from './fake-sandbox'
import { type ActivePass, providerRefusal, SUMMARY_MAX } from './harness'
import {
  CODEX_VERSION,
  codexCredentialFromEnv,
  codexHarness,
  cleaned,
  parseCodexResult,
  placeholderAuth,
  rolloutModel,
} from './harness-codex'

const jwt = (claims: object) =>
  `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.real-signature`

const SECRET_ACCESS = (exp: number) => jwt({ exp, client_id: 'app_test', sub: 'user' })
const NOW = 1_800_000_000_000

function loginDir(expInSeconds: number, refresh = 'refresh-real') {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  writeFileSync(
    join(home, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: jwt({ email: 'a@b.c', plan: 'plus' }),
        access_token: SECRET_ACCESS(NOW / 1000 + expInSeconds),
        refresh_token: refresh,
        account_id: 'acct-1',
      },
      last_refresh: '2026-11-04T00:00:00Z',
    }),
  )
  return home
}

const line = (event: object) => JSON.stringify(event)

describe('Codex answer', () => {
  it('keeps the whole last message apart when it is longer than the summary', () => {
    const text = 'z'.repeat(SUMMARY_MAX + 5_000)
    const stdout = [
      line({ type: 'item.completed', item: { type: 'agent_message', text } }),
      line({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
    ].join('\n')

    const result = parseCodexResult(0, stdout, '', 'gpt-6.2-sol')

    expect(result.summary).toHaveLength(SUMMARY_MAX)
    expect(result.answer).toBe(text)
  })
})

describe('Codex pass cost', () => {
  const turn = line({
    type: 'turn.completed',
    usage: {
      input_tokens: 100_000,
      cached_input_tokens: 20_000,
      output_tokens: 1_000,
    },
  })
  const credential = { kind: 'api-key', secret: 'k' } as const
  const input = { prompt: 'P', cwd: '/work', timeoutMs: 5 }

  it('estimates each turn on the reported model before falling back to the configured one', () => {
    const stdout = [line({ type: 'thread.started', model: 'gpt-6.1-terra' }), turn, turn].join('\n')
    const result = parseCodexResult(0, stdout, '', 'gpt-6.2-sol')
    expect(result).toMatchObject({ costEstimated: true, model: 'gpt-6.1-terra', tokensIn: 200_000 })
    // Codex counts the cached input inside its input; it reports no cache writes (#1897).
    expect(result).toMatchObject({ cacheReadTokens: 40_000 })
    expect(result).not.toHaveProperty('cacheCreationTokens')
    expect(result.costUsd).toBeCloseTo(0.172, 8)
    expect(
      parseCodexResult(0, stdout + '\n' + line({ type: 'turn.completed' }), '').costUsd,
    ).toBeUndefined()
  })

  it('leaves cost unknown and warns only once per unpriced model', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { backend } = await new FakeSandbox(() => ({ stdout: turn })).create({
        timeoutMs: 1,
        egress: [],
      })
      for (const model of ['unpriced-a', 'unpriced-a', 'unpriced-b']) {
        const result = await codexHarness(credential, {}, { model }).run(backend, input)
        expect(result.costUsd).toBeUndefined()
        expect(result.costEstimated).toBeUndefined()
      }
      expect(warn.mock.calls).toEqual([
        ['codex_cost_unknown model=unpriced-a'],
        ['codex_cost_unknown model=unpriced-b'],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  async function continued(first: string, second: string, model?: string) {
    let pass: ActivePass
    let calls = 0
    const sandbox = new FakeSandbox(
      (command) => {
        if (command.includes('pkill')) return {}
        if (++calls === 1) void pass.send('continue')
        return { stdout: calls === 1 ? first : second, exitCode: calls === 1 ? 143 : 0 }
      },
      { streaming: true },
    )
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const harness = codexHarness(credential, {}, { model })
    return harness.resume!(backend, '019a0000-0000-7000-8000-000000000001', {
      ...input,
      onEvent: () => {},
      live: { attach: (p) => (pass = p) },
    })
  }

  const million = line({
    type: 'turn.completed',
    usage: { input_tokens: 1_000_000, output_tokens: 0 },
  })
  const terra = [line({ type: 'thread.started', model: 'gpt-6.1-terra' }), million].join('\n')

  it('uses the configured model when the resumed process reports none', async () => {
    const result = await continued(terra, million, 'gpt-6.2-sol')
    expect(result).toMatchObject({
      tokensIn: 2_000_000,
      costUsd: 3,
      costEstimated: true,
      model: null,
    })
  })

  it('leaves the pass unpriced when the resumed process has no model or fallback', async () => {
    const result = await continued(terra, million)
    expect(result.tokensIn).toBe(2_000_000)
    expect(result.costUsd).toBeUndefined()
    expect(result.costEstimated).toBeUndefined()
    expect(result.model).toBeNull()
  })

  it('does not attribute an unidentified first segment to a later reported model', async () => {
    const result = await continued(million, terra)
    expect(result.costUsd).toBeUndefined()
    expect(result.model).toBeNull()
  })

  it('keeps a turn override local to that turn within a process', () => {
    const stdout = [line({ type: 'turn.started', model: 'gpt-6.1-terra' }), million, million].join(
      '\n',
    )
    const result = parseCodexResult(0, stdout, '', 'gpt-6.2-sol')
    expect(result).toMatchObject({ costUsd: 3, model: null, tokensIn: 2_000_000 })
  })

  it('discards the model override when a turn fails', () => {
    const stdout = [
      line({ type: 'turn.started', model: 'gpt-6.1-terra' }),
      line({ type: 'turn.failed' }),
      million,
    ].join('\n')
    expect(parseCodexResult(1, stdout, '', 'gpt-6.2-sol').costUsd).toBe(2)
  })

  it('keeps completed usage across an interrupted live resume', async () => {
    const result = await continued(turn, turn, 'gpt-6.1-terra')
    expect(result).toMatchObject({
      ok: true,
      costEstimated: true,
      tokensIn: 200_000,
      tokensOut: 2_000,
    })
    expect(result.costUsd).toBeCloseTo(0.172, 8)
  })
})

describe('parseCodexResult', () => {
  it('reads the thread id and the last thing the agent said', () => {
    const stdout = [
      line({ type: 'thread.started', thread_id: '019a0000-0000-7000-8000-000000000001' }),
      line({ type: 'item.completed', item: { type: 'agent_message', text: 'first' } }),
      line({ type: 'item.completed', item: { type: 'agent_message', text: 'Added truncate.' } }),
      line({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join('\n')

    expect(parseCodexResult(0, stdout, '')).toEqual({
      ok: true,
      summary: 'Added truncate.',
      sessionId: '019a0000-0000-7000-8000-000000000001',
      tokensIn: 10,
      tokensOut: 5,
    })
  })

  it('adds up the tokens of every turn, and reports none when the stream gave none', () => {
    const turns = [
      line({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
      line({ type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 1 } }),
    ].join('\n')
    expect(parseCodexResult(0, turns, '')).toMatchObject({ tokensIn: 14, tokensOut: 6 })
    const bare = parseCodexResult(0, line({ type: 'turn.completed' }), '')
    expect(bare).not.toHaveProperty('tokensIn')
    expect(bare).not.toHaveProperty('tokensOut')
  })

  it('says which model and effort the agent was told to use', () => {
    const credential = { kind: 'api-key', secret: 'sk-x' } as const
    const told = codexHarness(credential, {}, { model: 'gpt-6.1-sol', effort: 'high' })
    expect(told).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' })
    expect(codexHarness(credential)).not.toHaveProperty('model')
  })

  it('is not ok without a completed turn, and ignores transport fallbacks', () => {
    const stdout = line({ type: 'error', message: 'Falling back from WebSockets to HTTPS' })
    const result = parseCodexResult(0, stdout, 'boom')
    expect(result.ok).toBe(false)
    expect(result.summary).toContain('boom')
    expect(result.quota).toBeUndefined()
  })

  it('keeps a plain failure apart from a quota stop', () => {
    const stdout = line({ type: 'turn.failed', error: { message: 'model not found' } })
    const result = parseCodexResult(1, stdout, '')
    expect(result).toMatchObject({ ok: false, summary: 'codex failed: model not found' })
    expect(result.quota).toBeUndefined()
  })
})

describe('a refusal of the provider, from the error event Codex prints (#1045)', () => {
  const failedWith = (message: string) =>
    [line({ type: 'error', message }), line({ type: 'turn.failed', error: { message } })].join('\n')

  it.each([
    ['You’ve hit your usage limit. Try again at Nov 5th, 2026 11:48 AM.', 'quota'],
    ['unexpected status 429 Too Many Requests: {"type":"usage_limit_reached"}', 'quota'],
    ['unexpected status 400 Bad Request: {"code":"insufficient_quota"}', 'quota'],
    ['unexpected status 401 Unauthorized: {"code":"token_expired"}', 'unauthorized'],
    ['exceeded retry limit, last status: 503 Service Unavailable', 'transient'],
    ['unexpected status 500 Internal Server Error', 'transient'],
    ['stream disconnected before completion: error sending request', 'transient'],
    ['unexpected status 401 Unauthorized: {"error":{"status": 401}}', 'unauthorized'],
    ['{"error":{"message":"Unauthorized","status":401}}', 'unauthorized'],
    ['request failed (401)', 'unauthorized'],
    ['request (200) failed: unexpected status 429 Too Many Requests', 'quota'],
    ['request (401) failed: HTTP 503', 'transient'],
    [
      'Connection failed: error sending request for url (https://chatgpt.com/backend-api)',
      'transient',
    ],
    [
      'Error while reading the server response: connection closed before message completed',
      'transient',
    ],
    ['Selected model is at capacity. Please try a different model.', 'transient'],
    ['socket hang up', 'transient'],
  ] as const)('reads %s as %s', (message, refusal) => {
    expect(providerRefusal(parseCodexResult(1, failedWith(message), ''))).toBe(refusal)
  })

  it.each([
    'model not found',
    'the agent said: context limit reached',
    'unexpected status 400 Bad Request: context_length_exceeded',
  ])('reads no refusal from %s', (message) => {
    const result = parseCodexResult(1, failedWith(message), '')
    expect(result.ok).toBe(false)
    expect(providerRefusal(result)).toBeUndefined()
  })

  it('reads a compact JSON status 401 as unauthorized (#1063)', () => {
    const result = parseCodexResult(1, failedWith('{"status":401,"error":"bad token"}'), '')
    expect(result).toMatchObject({ ok: false, unauthorized: true })
  })

  it.each([
    ['Error: unexpected status 401 Unauthorized', 'unauthorized'],
    ['ERROR: request failed (401)', 'unauthorized'],
    ['{"error":{"code":"token_expired"}}', 'unauthorized'],
    ['ERROR: You’ve hit your usage limit. Try again at 3pm.', 'quota'],
    ['{"error":{"type":"usage_limit_reached","status":429}}', 'quota'],
    ['{"error":{"code":"insufficient_quota"}}', 'quota'],
    [
      'Error: unexpected status 401 Unauthorized, url: https://chatgpt.com/backend-api/codex/responses',
      'unauthorized',
    ],
  ] as const)('reads %s on stderr, with no error event, as %s (#1063)', (stderr, refusal) => {
    expect(providerRefusal(parseCodexResult(1, '', `(node:1) Warning: x\n${stderr}\n`))).toBe(
      refusal,
    )
  })

  it('reads no refusal from a stderr line that quotes the status of something else (#1063)', () => {
    const stderr =
      'fetch of https://example.com failed: HTTP 429\nwarning: status 401 from a mirror\n'
    expect(providerRefusal(parseCodexResult(1, '', stderr))).toBeUndefined()
  })

  it.each([
    '{"level":"error","msg":"GET https://registry.npmjs.org failed","status":401}',
    'request failed: fetch of https://example.com: HTTP 429',
    'HTTP 429 from https://example.com mirror',
    'request failed: fetch of example.com: HTTP 429',
    'request failed: fetch of registry.npmjs.org (401)',
    'HTTP 429 from https://chatgpt.com.example.io',
    'HTTP 429 from notchatgpt.com',
    'HTTP 429 from https://openai.com.evil.io/v1',
  ])('reads no refusal from the stderr line %s, about something else (#1074, #1091)', (stderr) => {
    const result = parseCodexResult(1, '', `${stderr}\n`)
    expect(result.ok).toBe(false)
    expect(providerRefusal(result)).toBeUndefined()
  })

  it.each([
    ['Error: unexpected status 401 Unauthorized, url: https://chatgpt.com.', 'unauthorized'],
    ['Error: unexpected status 401 Unauthorized, url: https://chatgpt.com, again', 'unauthorized'],
    ['request failed: https://api.openai.com/v1/responses.json: HTTP 429', 'quota'],
    ['request failed: https://API.OpenAI.com, HTTP 429', 'quota'],
    ['HTTP 401 from chatgpt.com.', 'unauthorized'],
    ['unexpected status 401 from model gpt-5.1 at 15:32:00.441Z', 'unauthorized'],
  ] as const)('reads %s, which names only the provider, as %s (#1091)', (stderr, refusal) => {
    expect(providerRefusal(parseCodexResult(1, '', `${stderr}\n`))).toBe(refusal)
  })

  it.each([
    '{"type":"usage_limit_reached","status":429}',
    '{"status":401,"error":"bad token"}',
    '{"error":{"message":"Unauthorized","status":401}}',
    '{"error":{"type":"invalid_request_error","code":"context_length_exceeded"}}',
    '{"error":{"code":"usage_limit_reached"',
  ])('reads no refusal from the JSON stderr line %s, not a known error body (#1074)', (stderr) => {
    expect(providerRefusal(parseCodexResult(1, '', `${stderr}\n`))).toBeUndefined()
  })

  it('reads a refusal from a stderr line in the tracing format Codex 0.166 logs its errors in (#1063)', () => {
    // The prefix is the one Codex 0.166.0 printed when recorded; the message after it is written by hand.
    const prefix = '2026-11-29T15:32:00.441182Z ERROR codex_api::endpoint::responses: '
    const refused = `${prefix}unexpected status 401 Unauthorized\n`
    expect(providerRefusal(parseCodexResult(1, '', refused))).toBe('unauthorized')
    const quoted = `${prefix}fetch of https://example.com failed: HTTP 429\n`
    expect(providerRefusal(parseCodexResult(1, '', quoted))).toBeUndefined()
  })

  it('reads no refusal from stderr of a pass cut at its limit (#1063)', () => {
    const result = parseCodexResult(124, '', 'ERROR: HTTP 401 Unauthorized\n')
    expect(result).toMatchObject({ ok: false, timedOut: true })
    expect(providerRefusal(result)).toBeUndefined()
  })

  it('reads no 5xx from stderr, and nothing from stderr once the stream had an error event', () => {
    expect(providerRefusal(parseCodexResult(1, '', 'unexpected status 503'))).toBeUndefined()
    const stdout = failedWith('model not found')
    expect(providerRefusal(parseCodexResult(1, stdout, 'HTTP 401 token_expired'))).toBeUndefined()
  })

  it('never reads the refusal from the agent last words', () => {
    const said = line({
      type: 'item.completed',
      item: { type: 'agent_message', text: 'HTTP 401 (401) token_expired, usage limit reached' },
    })
    expect(providerRefusal(parseCodexResult(1, said, ''))).toBeUndefined()
  })

  it('reads a finished pass as no refusal, and a kill of its process as transient', () => {
    expect(providerRefusal(parseCodexResult(0, line({ type: 'turn.completed' }), ''))).toBe(
      undefined,
    )
    expect(parseCodexResult(137, '', '')).toMatchObject({ ok: false, transient: true })
  })

  it('marks a pass cut at its limit as timed out, apart from the refusal it reports', () => {
    const result = parseCodexResult(124, '', 'socket hang up')
    expect(result).toMatchObject({ ok: false, timedOut: true })
    expect(providerRefusal(result)).toBeUndefined()
  })
})

describe('a failure with no event that says why', () => {
  const warning =
    '(node:168) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental, expect them to change at any time.\n(Use `node --trace-warnings ...` to show where the warning was created)\n'

  it('does not report what Node says about itself as the reason, and gives the exit code instead', () => {
    const result = parseCodexResult(1, '', warning)
    expect(result.ok).toBe(false)
    expect(result.summary).toBe('codex failed: exit 1')
    expect(result.summary).not.toContain('UNDICI')
  })

  it('keeps what the agent did print to stderr, without the noise around it', () => {
    const result = parseCodexResult(2, '', `${warning}error: unexpected argument\n`)
    expect(result.summary).toBe('codex failed: error: unexpected argument (exit 2)')
  })

  it('says a kill with 137 is most likely memory, so it is treated as a failure of the environment', () => {
    const result = parseCodexResult(137, '', warning)
    expect(result.summary).toBe('codex failed: killed (most likely out of memory), exit 137')
    expect(retryableFailure({ error: result.summary })).toBe('environment')
  })

  it('cleans only lines that are Node noise', () => {
    expect(cleaned('(node:1) Warning: x\nreal error\n(Use `node --trace-warnings`)\n')).toBe(
      'real error',
    )
    expect(cleaned('')).toBe('')
    expect(cleaned('a (node:1) in the middle\n')).toBe('a (node:1) in the middle')
  })
})

describe('codexCredentialFromEnv', () => {
  const home = '/factory-home'
  const has = (yes: boolean) => () => yes

  it('prefers an API key, then a login in the factory home', () => {
    expect(codexCredentialFromEnv({ OPENAI_API_KEY: 'k' }, has(true))).toEqual({
      kind: 'api-key',
      secret: 'k',
    })
    expect(codexCredentialFromEnv({ FACTORY_CODEX_HOME: home }, has(true))).toEqual({
      kind: 'subscription',
      home,
    })
  })

  it('lets FACTORY_CODEX_AUTH choose and says what is missing', () => {
    expect(
      codexCredentialFromEnv(
        { OPENAI_API_KEY: 'k', FACTORY_CODEX_AUTH: 'subscription', FACTORY_CODEX_HOME: home },
        has(true),
      ).kind,
    ).toBe('subscription')
    expect(() => codexCredentialFromEnv({ FACTORY_CODEX_HOME: home }, has(false))).toThrow(
      /connect Codex from the Setup page/,
    )
    expect(() => codexCredentialFromEnv({ FACTORY_CODEX_AUTH: 'api-key' }, has(true))).toThrow(
      /OPENAI_API_KEY is not set/,
    )
    expect(() => codexCredentialFromEnv({ FACTORY_CODEX_AUTH: 'x' }, has(true))).toThrow(
      /api-key or subscription/,
    )
  })

  it('treats an empty FACTORY_CODEX_AUTH as unset', () => {
    expect(() =>
      codexCredentialFromEnv({ FACTORY_CODEX_AUTH: '', FACTORY_CODEX_HOME: home }, has(false)),
    ).toThrow(/OPENAI_API_KEY is not set and there is no Codex login/)
    expect(
      codexCredentialFromEnv({ OPENAI_API_KEY: 'k', FACTORY_CODEX_AUTH: '' }, has(true)),
    ).toEqual({
      kind: 'api-key',
      secret: 'k',
    })
  })
})

describe('placeholderAuth', () => {
  it('keeps the claims Codex reads and none of the secrets', () => {
    const login = {
      accessToken: SECRET_ACCESS(NOW / 1000 + 100),
      idToken: jwt({ plan: 'plus' }),
      accountId: 'acct-1',
    }

    const text = placeholderAuth(login, () => NOW)
    const auth = JSON.parse(text)

    expect(text).not.toContain('real-signature')
    expect(text).not.toContain('refresh-real')
    expect(auth.tokens.refresh_token).toBe('placeholder-not-a-secret')
    expect(auth.tokens.account_id).toBe('acct-1')
    expect(auth.tokens.access_token.split('.')[1]).toBe(login.accessToken.split('.')[1])
  })
})

describe('codexHarness', () => {
  const input = { prompt: 'PROMPT', cwd: '/work/repo', timeoutMs: 5 }
  const done = line({ type: 'turn.completed' })

  it('signs an API key at api.openai.com and leaves the sandbox a placeholder', async () => {
    const harness = codexHarness({ kind: 'api-key', secret: 'sk-real' })
    const sandbox = new FakeSandbox(() => ({ stdout: done }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })

    expect(await harness.egress()).toEqual([
      { domain: 'api.openai.com', headers: { authorization: 'Bearer sk-real' } },
    ])
    await harness.prepare?.(backend)
    const result = await harness.run(backend, input)

    expect(result.ok).toBe(true)
    const everything = [...sandbox.backend.commands, ...sandbox.backend.files.values()].join('\n')
    expect(everything).not.toContain('sk-real')
    const run = sandbox.backend.commands.at(-1)!
    expect(run).toContain("cd '/work/repo' && OPENAI_API_KEY=placeholder-not-a-secret")
    expect(run).toContain(
      'exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --json -',
    )
    expect(run).toContain('< /tmp/factory-prompt.md')
    expect(sandbox.backend.commands[0]).toContain(`@openai/codex@${CODEX_VERSION}`)
  })

  it('populates engineModels after one subscription pass without a host CLI cache', async ({
    onTestFinished,
  }) => {
    const home = loginDir(5 * 24 * 3600)
    vi.stubEnv('HOME', home)
    onTestFinished(() => {
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    })
    const env = { FACTORY_CODEX_HOME: home }
    expect(engineModels(env).codex.models).toEqual([])
    const harness = codexHarness(
      { kind: 'subscription', home },
      {
        now: () => NOW,
        fetch: async () =>
          Response.json({
            models: [
              {
                slug: 'gpt-6.1-terra',
                visibility: 'list',
                supported_reasoning_levels: [{ effort: 'high' }],
              },
            ],
          }),
      },
    )
    const sandbox = new FakeSandbox(() => ({ stdout: done }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: await harness.egress() })
    await harness.prepare?.(backend)
    expect((await harness.run(backend, input)).ok).toBe(true)
    expect(engineModels(env).codex).toMatchObject({
      models: [{ id: 'gpt-6.1-terra', efforts: ['high'] }],
      efforts: ['high'],
    })
  })

  it('signs the subscription access token at chatgpt.com and installs a placeholder login', async () => {
    const home = loginDir(5 * 24 * 3600)
    const access = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')).tokens.access_token
    const harness = codexHarness(
      { kind: 'subscription', home },
      { now: () => NOW, fetch: async () => new Response(null, { status: 503 }) },
    )
    const sandbox = new FakeSandbox(() => ({ stdout: done }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })

    expect(await harness.egress()).toEqual([
      { domain: 'chatgpt.com', headers: { authorization: `Bearer ${access}` } },
    ])
    await harness.prepare?.(backend)

    const everything = [...sandbox.backend.commands, ...sandbox.backend.files.values()].join('\n')
    expect(everything).not.toContain('refresh-real')
    expect(everything).not.toContain('real-signature')
    expect(sandbox.backend.files.get('/tmp/codex-auth.json')).toContain('placeholder-not-a-secret')
    expect(sandbox.backend.commands.some((c) => c.includes('chmod 600'))).toBe(true)
  })

  it('stops when codex does not install', async () => {
    const harness = codexHarness({ kind: 'api-key', secret: 'k' })
    const sandbox = new FakeSandbox((c) =>
      c.includes('--version') ? { exitCode: 127, stderr: 'not found' } : { stdout: 'npm ERR!' },
    )
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    await expect(harness.prepare?.(backend)).rejects.toThrow(/codex did not install/)
  })

  it('answers the command of its own CLI on a session, and refuses an id that is not a UUID', () => {
    const harness = codexHarness({ kind: 'api-key', secret: 'k' })
    const id = '019a0000-0000-7000-8000-000000000001'
    expect(harness.interactive?.(id)).toBe(
      `OPENAI_API_KEY=placeholder-not-a-secret $HOME/.local/bin/codex resume ${id}`,
    )
    expect(() => harness.interactive?.('x; rm -rf /')).toThrow(/UUID/)
  })

  it('resumes a session by id, and refuses an id that is not a UUID', async () => {
    const harness = codexHarness({ kind: 'api-key', secret: 'k' })
    const sandbox = new FakeSandbox(() => ({ stdout: done }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const id = '019a0000-0000-7000-8000-000000000001'

    await harness.resume?.(backend, id, input)
    expect(sandbox.backend.commands.at(-1)).toContain(`exec resume ${id} --skip-git-repo-check`)

    await expect(harness.resume?.(backend, 'x; rm -rf /', input)).rejects.toThrow(/UUID/)
  })

  it('refuses a files-only pass, since it cannot take the shell away', async () => {
    const harness = codexHarness({ kind: 'api-key', secret: 'k' })
    const sandbox = new FakeSandbox(() => ({ stdout: done }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    await expect(harness.run(backend, { ...input, readFilesOnly: true })).rejects.toThrow(
      /without a shell/,
    )
    expect(sandbox.backend.commands.some((c) => c.includes('codex exec'))).toBe(false)
  })

  it('resumes an ask turn read-only, with no bypass, the prompt by file', async () => {
    const harness = codexHarness({ kind: 'api-key', secret: 'k' })
    const sandbox = new FakeSandbox(() => ({ stdout: done }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const id = '019a0000-0000-7000-8000-000000000001'

    await harness.resume?.(backend, id, { ...input, ask: true })
    const command = sandbox.backend.commands.at(-1)!
    expect(command).toContain(`exec --sandbox read-only resume ${id} --skip-git-repo-check`)
    expect(command).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(command).toContain('< /tmp/factory-prompt.md')
  })

  it('starts an ask turn read-only with the prompt by file', async () => {
    const harness = codexHarness({ kind: 'api-key', secret: 'k' })
    const sandbox = new FakeSandbox(() => ({ stdout: done }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })

    await harness.run(backend, { ...input, ask: true })
    const command = sandbox.backend.commands.at(-1)!
    expect(command).toContain('exec --sandbox read-only --skip-git-repo-check')
    expect(command).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(command).toContain('< /tmp/factory-prompt.md')
  })
})

describe('codexHarness in a directory with a space', () => {
  it('changes into the directory, and runs nothing that follows the space', async () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-cwd-'))
    const cwd = join(root, "work dir; touch pwned '$(x)")
    mkdirSync(cwd)
    try {
      const harness = codexHarness({ kind: 'api-key', secret: 'sk' })
      const sandbox = new FakeSandbox(() => ({ stdout: line({ type: 'turn.completed' }) }))
      const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })

      await harness.prepare?.(backend)
      await harness.run(backend, { prompt: 'P', cwd, timeoutMs: 5 })

      const run = sandbox.backend.commands.at(-1)!
      const cd = run.slice(0, run.indexOf(' && '))
      const pwd = execFileSync('sh', ['-c', `${cd} && pwd -P`], { cwd: root, encoding: 'utf8' })
      expect(pwd.trim()).toBe(realpathSync(cwd))
      expect(existsSync(join(root, 'pwned'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('codexHarness model and effort', () => {
  const done = JSON.stringify({ type: 'turn.completed' })
  const command = async (options: { model?: string; effort?: string }, resume?: string) => {
    const harness = codexHarness({ kind: 'api-key', secret: 'k' }, {}, options)
    const sandbox = new FakeSandbox(() => ({ stdout: done }))
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    const input = { prompt: 'P', cwd: '/work/repo', timeoutMs: 5 }
    if (resume) await harness.resume!(backend, resume, input)
    else await harness.run(backend, input)
    return sandbox.backend.commands.at(-1)!
  }

  it('leaves Codex its own default when nobody chose a model, and names the chosen one (#2042)', async () => {
    const run = await command({})
    expect(run).toContain('exec --skip-git-repo-check')
    expect(run).not.toContain(' -m ')
    expect(await command({ model: 'gpt-6.2-sol' })).toContain(
      'exec -m gpt-6.2-sol --skip-git-repo-check',
    )
  })

  it('records the model the rollout names when nobody chose one, in a pass an owner can reach (#2042)', async () => {
    const id = '019a0000-0000-7000-8000-0000000000aa'
    const stream = [
      JSON.stringify({ type: 'thread.started', thread_id: id }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
      }),
    ].join('\n')
    const context = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } })
    const sandbox = new FakeSandbox(
      (command) => (command.includes('turn_context') ? { stdout: context } : { stdout: stream }),
      { streaming: true },
    )
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const live = { attach: () => {} }
    const result = await codexHarness({ kind: 'api-key', secret: 'k' }).run(backend, {
      prompt: 'P',
      cwd: '/work/repo',
      timeoutMs: 5,
      live,
    })
    expect(sandbox.backend.commands.some((c) => c.includes(`rollout-*-${id}.jsonl`))).toBe(true)
    expect(result).toMatchObject({
      ok: true,
      model: 'gpt-6.3-astra',
      costUsd: 8,
      costEstimated: true,
    })
  })

  it('reads no rollout for a chosen model, and leaves a pass whose rollout names none unpriced', async () => {
    const id = '019a0000-0000-7000-8000-0000000000bb'
    const stream = [
      JSON.stringify({ type: 'thread.started', thread_id: id }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
      }),
    ].join('\n')
    const input = { prompt: 'P', cwd: '/work/repo', timeoutMs: 5 }

    const told = new FakeSandbox(() => ({ stdout: stream }))
    const chosen = await codexHarness(
      { kind: 'api-key', secret: 'k' },
      {},
      { model: 'gpt-6.1-terra' },
    ).run((await told.create({ timeoutMs: 1, egress: [] })).backend, input)
    expect(told.backend.commands.some((c) => c.includes('turn_context'))).toBe(false)
    expect(chosen).toMatchObject({ model: 'gpt-6.1-terra', costUsd: 1 })

    const none = new FakeSandbox((command) =>
      command.includes('turn_context') ? {} : { stdout: stream },
    )
    const unknown = await codexHarness({ kind: 'api-key', secret: 'k' }).run(
      (await none.create({ timeoutMs: 1, egress: [] })).backend,
      input,
    )
    expect(unknown.model).toBeUndefined()
    expect(unknown.costUsd).toBeUndefined()
  })

  it('reads the model of the last turn context of a rollout, and nothing from a line it cannot trust', () => {
    const context = (model: unknown) => JSON.stringify({ type: 'turn_context', payload: { model } })
    expect(
      rolloutModel([context('gpt-6.1-sol'), '{cut', context('gpt-6.3-astra')].join('\n')),
    ).toBe('gpt-6.3-astra')
    expect(
      rolloutModel(JSON.stringify({ type: 'session_meta', payload: { model: 'x' } })),
    ).toBeUndefined()
    expect(rolloutModel(context('a; rm -rf /'))).toBeUndefined()
    expect(rolloutModel('')).toBeUndefined()
  })

  it('tells it the same when it picks a session back up', async () => {
    const run = await command(
      { model: 'gpt-6-luna', effort: 'low' },
      '11111111-1111-4111-8111-111111111111',
    )
    expect(run).toContain(
      'exec resume 11111111-1111-4111-8111-111111111111 -m gpt-6-luna -c model_reasoning_effort=low --skip-git-repo-check',
    )
  })

  it('refuses a name a shell would read', () => {
    expect(() => codexHarness({ kind: 'api-key', secret: 'k' }, {}, { model: 'a b' })).toThrow(
      /not a plain name/,
    )
    expect(() =>
      codexHarness({ kind: 'api-key', secret: 'k' }, {}, { effort: 'high; id' }),
    ).toThrow(/not a plain name/)
  })
})

describe('a watched Codex run', () => {
  it('hands each completed step over while it works, and reads the result as before', async () => {
    const stdout = [
      line({ type: 'thread.started', thread_id: '019a0000-0000-7000-8000-000000000001' }),
      line({ type: 'item.completed', item: { type: 'agent_message', text: 'Added it.' } }),
      line({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join('\n')
    const sandbox = new FakeSandbox(() => ({ stdout }), { streaming: true })
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const seen: unknown[] = []

    const result = await codexHarness({ kind: 'api-key', secret: 'sk-real' }).run(backend, {
      prompt: 'P',
      cwd: '/work',
      timeoutMs: 5,
      onEvent: (event) => seen.push(event),
    })

    expect(result).toMatchObject({ ok: true, summary: 'Added it.' })
    expect(seen).toEqual([
      { kind: 'message', content: 'Added it.' },
      { kind: 'cost', content: '10 tokens in, 5 out' },
    ])
  })
})

describe('cancelling a watched Codex pass', () => {
  const thread = line({ type: 'thread.started', thread_id: '019a0000-0000-7000-8000-000000000001' })
  const execs = (sandbox: FakeSandbox) =>
    sandbox.backend.commands.filter((c) => c.includes('exec') && !c.includes('pkill'))

  it('ends the step, keeps the thread and does not resume', async () => {
    let pass: { cancel?: () => Promise<void> } | undefined
    const sandbox = new FakeSandbox(
      (command) => {
        if (command.includes('pkill')) return {}
        void pass?.cancel?.()
        return { stdout: thread, exitCode: 143 }
      },
      { streaming: true },
    )
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const result = await codexHarness({ kind: 'api-key', secret: 'sk-real' }).run(backend, {
      prompt: 'P',
      cwd: '/work',
      timeoutMs: 5,
      onEvent: () => {},
      live: { attach: (p) => (pass = p) },
    })
    expect(result).toMatchObject({
      ok: false,
      summary: 'Stopped.',
      sessionId: '019a0000-0000-7000-8000-000000000001',
    })
    expect(execs(sandbox)).toHaveLength(1)
    expect(sandbox.backend.commands.some((c) => c.includes("pkill -f '[c]odex exec'"))).toBe(true)
  })

  it('starts nothing when the stop came before the process ran', async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: thread }), { streaming: true })
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const result = await codexHarness({ kind: 'api-key', secret: 'sk-real' }).run(backend, {
      prompt: 'P',
      cwd: '/work',
      timeoutMs: 5,
      onEvent: () => {},
      live: { attach: (p) => void p.cancel?.() },
    })
    expect(result).toMatchObject({ ok: false, summary: 'Stopped.' })
    expect(execs(sandbox)).toHaveLength(0)
  })
})

describe('a login the provider refused', () => {
  const refusal = line({
    type: 'turn.failed',
    error: { message: 'HTTP 401 "code": "token_expired"' },
  })

  it('reads a 401 as a refusal of the login, not as a quota stop or a plain failure', () => {
    expect(parseCodexResult(1, refusal, '')).toMatchObject({ ok: false, unauthorized: true })
    expect(
      parseCodexResult(1, line({ type: 'turn.failed', error: { message: 'boom' } }), ''),
    ).not.toHaveProperty('unauthorized')
  })

  it('classifies a refused or unrenewable Codex login as an environment failure that retries', () => {
    const error =
      'Codex login was refused and could not be renewed (invalid_grant): connect Codex again'
    expect(retryableFailure({ error })).toBe('environment')
  })

  it('renews the token the sandbox holds, puts the new one there, and does not trust a replaced store blindly', async () => {
    const home = loginDir(66 * 3600)
    const env = { FACTORY_CODEX_HOME: home }
    const harness = codexHarness({ kind: 'subscription', home }, { now: () => NOW })
    const installed = SECRET_ACCESS(NOW / 1000 + 66 * 3600)
    await saveCodexLogin(
      {
        access: 'replacement-access',
        refresh: 'r2',
        expires: NOW + 9 * 86_400_000,
        idToken: jwt({ email: 'a@b.c' }),
      },
      env,
    )
    const sandbox = new FakeSandbox()
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })

    // A separate instance, with no cached login: the store was replaced, so no renewal is needed.
    const rules = await harness.reauthorize!(backend, installed)

    expect(rules).toEqual([
      { domain: 'chatgpt.com', headers: { authorization: 'Bearer replacement-access' } },
    ])
    expect(codexAccount(env)).toMatchObject({ connected: true })
  })

  it('offers no recovery for an API key, whose 401 is a plain failure of the run', () => {
    const harness = codexHarness({ kind: 'api-key', secret: 'k' })
    expect(harness.reauthorize).toBeUndefined()
    expect(harness.markRefused).toBeUndefined()
  })
})

it('installs x for the builder and clears it before a disabled resume', async () => {
  const sandbox = new FakeSandbox((command) =>
    command.includes('factory-prompt.md') ? { stdout: '{}' } : undefined,
  )
  const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
  const harness = codexHarness({ kind: 'api-key', secret: 'k' })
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
  expect(sandbox.backend.commands.at(-1)).toContain(' -c "$disabled"')
  expect(sandbox.backend.files.get('/tmp/factory-codex-skills/x/SKILL.md')).toBe(manifest)
  expect(sandbox.backend.commands.join(' ')).toContain('$HOME/.agents/skills')
  expect(sandbox.backend.commands.at(-1)).toContain('enabled=false')
  config.assignments['o/r'] = { [checkout[0].id]: [] }
  const start = sandbox.backend.commands.length
  const uploaded = vi.spyOn(backend, 'uploadFile')
  await harness.resume!(backend, '7db0be59-83ce-4961-a568-391f7b5c0327', {
    ...input,
    skills: selected(),
  })
  expect(sandbox.backend.commands[start]).toContain('rm -rf')
  expect(uploaded.mock.calls.some(([path]) => path.endsWith('/x/SKILL.md'))).toBe(false)
  expect(sandbox.backend.commands.at(-1)).toContain(' -c "$disabled"')
})
