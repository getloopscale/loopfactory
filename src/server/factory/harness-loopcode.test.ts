import { describe, expect, it } from 'vitest'

import { FakeSandbox, type Reply } from './fake-sandbox'
import { providerRefusal, SUMMARY_MAX } from './harness'
import {
  LOOPCODE_SESSION_FOLDER,
  LOOPCODE_VERSION,
  loopcodeCredentialFromEnv,
  loopcodeHarness,
  parseLoopcodeResult,
  PLACEHOLDER_KEY,
} from './harness-loopcode'

const line = (event: object) => JSON.stringify(event)
const ID = 'exec-4b699a08-bb63-4d42-851a-4c71c7f0aad2'
const done = [
  line({ type: 'thread.started', thread_id: ID }),
  line({ type: 'item.completed', item: { id: 'item_msg', type: 'agent_message', text: 'Done.' } }),
  line({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
].join('\n')
const credential = { kind: 'openrouter', secret: 'sk-or-v1-the-real-secret' } as const
const input = { prompt: 'PROMPT', cwd: '/work/repo', timeoutMs: 5 }

async function sandboxed(reply: (command: string) => Reply | undefined = () => ({ stdout: done })) {
  const sandbox = new FakeSandbox(reply)
  const { backend } = await sandbox.create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
  return { sandbox, backend }
}

describe('loopcodeCredentialFromEnv', () => {
  it('takes the OpenRouter key, and says it is missing', () => {
    expect(loopcodeCredentialFromEnv({ OPENROUTER_API_KEY: 'k' })).toEqual({
      kind: 'openrouter',
      secret: 'k',
    })
    expect(() => loopcodeCredentialFromEnv({})).toThrow(/OPENROUTER_API_KEY/)
  })
})

describe('loopcodeHarness', () => {
  it('signs the key at openrouter.ai and leaves the sandbox a placeholder', async () => {
    const harness = loopcodeHarness(credential)
    const { sandbox, backend } = await sandboxed()

    expect(await harness.egress()).toEqual([
      { domain: 'openrouter.ai', headers: { authorization: `Bearer ${credential.secret}` } },
    ])
    await harness.prepare?.(backend)
    const result = await harness.run(backend, input)

    expect(result).toMatchObject({ ok: true, summary: 'Done.', sessionId: ID })
    const everything = [...sandbox.backend.commands, ...sandbox.backend.files.values()].join('\n')
    expect(everything).not.toContain(credential.secret)
    expect(sandbox.backend.files.get('/tmp/factory-prompt.md')).toBe('PROMPT')
    const run = sandbox.backend.commands.at(-1)!
    expect(run).toContain(`cd '/work/repo' && LOOPCODE_PROVIDER=openrouter`)
    expect(run).toContain(`OPENROUTER_API_KEY=${PLACEHOLDER_KEY}`)
    expect(run).toContain('$HOME/.local/bin/lpzcode --json -a never --skip-git-repo-check -')
    expect(run).toContain('< /tmp/factory-prompt.md')
  })

  it('installs the pinned version, and stops when it does not install', async () => {
    const { sandbox, backend } = await sandboxed()
    await loopcodeHarness(credential).prepare?.(backend)
    expect(sandbox.backend.commands[0]).toContain(`lpzcode@${LOOPCODE_VERSION}`)

    const broken = await sandboxed((c) =>
      c.includes('--version') ? { exitCode: 127, stderr: 'not found' } : { stdout: 'npm ERR!' },
    )
    await expect(loopcodeHarness(credential).prepare?.(broken.backend)).rejects.toThrow(
      /lpzcode did not install/,
    )
  })

  it('runs an ask turn read-only, and any other turn workspace-write', async () => {
    const { sandbox, backend } = await sandboxed()
    const harness = loopcodeHarness(credential)

    await harness.run(backend, { ...input, ask: true })
    expect(sandbox.backend.commands.at(-1)).toContain('LOOPCODE_SANDBOX_MODE=read-only')
    expect(sandbox.backend.commands.at(-1)).not.toContain('workspace-write')

    await harness.run(backend, input)
    expect(sandbox.backend.commands.at(-1)).toContain('LOOPCODE_SANDBOX_MODE=workspace-write')

    await harness.resume?.(backend, ID, { ...input, ask: true })
    expect(sandbox.backend.commands.at(-1)).toContain('LOOPCODE_SANDBOX_MODE=read-only')
  })

  it('resumes a session by id, and refuses an id that is not one of its own', async () => {
    const { sandbox, backend } = await sandboxed()
    const harness = loopcodeHarness(credential)

    await harness.resume?.(backend, ID, input)
    expect(sandbox.backend.commands.at(-1)).toContain(
      `lpzcode resume --json -a never --skip-git-repo-check ${ID} - < /tmp/factory-prompt.md`,
    )
    await expect(harness.resume?.(backend, 'exec-x; rm -rf /', input)).rejects.toThrow(/exec-/)
    await expect(
      harness.resume?.(backend, '4b699a08-bb63-4d42-851a-4c71c7f0aad2', input),
    ).rejects.toThrow(/exec-/)
  })

  it('answers the command of its own CLI on a session, with no secret', () => {
    const harness = loopcodeHarness(credential)
    const command = harness.interactive?.(ID)
    expect(command).toBe(
      `LOOPCODE_PROVIDER=openrouter OPENROUTER_API_KEY=${PLACEHOLDER_KEY} LOOPCODE_TRUST_ALL_DIRS=1 $HOME/.local/bin/lpzcode resume ${ID}`,
    )
    expect(() => harness.interactive?.('x; rm -rf /')).toThrow(/exec-/)
  })

  it('keeps its sessions under the folder LoopCode writes them to', () => {
    expect(loopcodeHarness(credential)).toMatchObject({
      name: 'loopcode',
      sessionFolder: LOOPCODE_SESSION_FOLDER,
    })
  })

  it('refuses a files-only pass, since it cannot take the shell away', async () => {
    const { sandbox, backend } = await sandboxed()
    await expect(
      loopcodeHarness(credential).run(backend, { ...input, readFilesOnly: true }),
    ).rejects.toThrow(/without a shell/)
    expect(sandbox.backend.commands.some((c) => c.includes('lpzcode'))).toBe(false)
  })

  it('tells the agent which model and effort, and refuses a name a shell would read', async () => {
    const { sandbox, backend } = await sandboxed()
    const harness = loopcodeHarness(credential, { model: 'gpt-5-mini', effort: 'high' })
    expect(harness).toMatchObject({ model: 'gpt-5-mini', effort: 'high' })
    await harness.run(backend, input)
    expect(sandbox.backend.commands.at(-1)).toContain('-m gpt-5-mini --effort high -')
    expect(() => loopcodeHarness(credential, { model: 'x; rm -rf /' })).toThrow(/plain name/)
  })

  it('hands each step over while a watched run works', async () => {
    const stdout = [
      line({ type: 'thread.started', thread_id: ID }),
      line({ type: 'item.started', item: { type: 'command_execution', command: 'run_shell' } }),
      line({
        type: 'item.completed',
        item: { type: 'command_execution', command: 'run_shell', status: 'completed' },
      }),
      done,
    ].join('\n')
    const sandbox = new FakeSandbox(() => ({ stdout }), { streaming: true })
    const { backend } = await sandbox.create({ timeoutMs: 1, egress: [] })
    const seen: unknown[] = []

    await loopcodeHarness(credential).run(backend, { ...input, onEvent: (e) => seen.push(e) })

    expect(seen).toEqual([
      { kind: 'tool_use', tool: 'run_shell', content: '' },
      { kind: 'tool_result', tool: 'run_shell', content: 'run_shell completed' },
      { kind: 'message', content: 'Done.' },
      { kind: 'cost', content: '10 tokens in, 5 out' },
    ])
  })
})

describe('parseLoopcodeResult', () => {
  it('keeps the whole last message apart when it is longer than the summary', () => {
    const text = 'y'.repeat(SUMMARY_MAX + 5_000)
    const stdout = [
      line({ type: 'thread.started', thread_id: ID }),
      line({ type: 'item.completed', item: { id: 'item_msg', type: 'agent_message', text } }),
      line({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join('\n')

    const result = parseLoopcodeResult(0, stdout, '')

    expect(result.summary).toHaveLength(SUMMARY_MAX)
    expect(result.answer).toBe(text)
  })

  it('reads the session, the last message and the tokens', () => {
    expect(parseLoopcodeResult(0, done, '')).toEqual({
      ok: true,
      summary: 'Done.',
      sessionId: ID,
      tokensIn: 10,
      tokensOut: 5,
    })
  })

  it('is not ok without a completed turn, and says what stderr said', () => {
    const result = parseLoopcodeResult(1, '', 'ERROR: no provider credential found')
    expect(result.ok).toBe(false)
    expect(result.summary).toBe('loopcode failed: ERROR: no provider credential found (exit 1)')
    expect(providerRefusal(result)).toBeUndefined()
  })

  it('reads a cut turn as a failure of the work, not of the provider', () => {
    const cut = [
      line({ type: 'thread.started', thread_id: ID }),
      line({ type: 'turn.failed', error: { message: 'turn cut: step_limit' } }),
    ].join('\n')
    const result = parseLoopcodeResult(2, cut, '')
    expect(result).toMatchObject({ ok: false, summary: 'loopcode failed: turn cut: step_limit' })
    expect(providerRefusal(result)).toBeUndefined()
  })

  it('never reads a refusal from the agent last words', () => {
    const said = [
      line({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'openrouter API error: rate_limit (HTTP 429)' },
      }),
    ].join('\n')
    expect(providerRefusal(parseLoopcodeResult(1, said, ''))).toBeUndefined()
  })

  it('reads a kill as transient and a pass cut at its limit as timed out', () => {
    expect(providerRefusal(parseLoopcodeResult(137, '', ''))).toBe('transient')
    expect(parseLoopcodeResult(124, '', '')).toMatchObject({ ok: false, timedOut: true })
  })
})
