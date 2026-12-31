import { describe, expect, it } from 'vitest'

import { TOOL_GUARD_DIR } from '../agents/hooks/tool-guard'
import { FakeBackend } from './fake-sandbox'
import { claudeCodeHarness } from './harness-claude'
import { harnessRegistry, toolGuardOf } from './harness-registry'

const KEY = 'loopscale_live_' + 'k3yth4tn3v3r3nt3rs0123456789'
/** The factory's own trust key: it never reaches a sandbox, not even on the firewall. */
const MAIN_KEY = 'loopscale_live_' + 'm41nk3yw1thwr1t3sc0pe0123'
const TRUST = {
  FACTORY_TRUST_BASE_URL: 'https://app.getloopscale.com/v1/trust',
  FACTORY_TRUST_TOKEN: MAIN_KEY,
  FACTORY_TRUST_GUARD_TOKEN: KEY,
  ANTHROPIC_API_KEY: 'sk-ant-test',
}
const RESULT = JSON.stringify({ is_error: false, result: 'done', session_id: 's' })

/** A sandbox whose Claude pass ends at once and whose decision log holds `log`. */
function sandbox(log = '', logRead = 0) {
  return new FakeBackend((command) => {
    if (command.includes('/tmp/factory-tool-guard-') && !command.includes('claude -p'))
      return logRead === 0 ? { stdout: log } : { exitCode: logRead, stderr: 'Permission denied' }
    if (command.includes('claude -p')) return { stdout: RESULT }
    return undefined
  })
}

/** Everything the factory put in the sandbox: every command and every file. */
const inside = (backend: FakeBackend) =>
  [...backend.commands, ...backend.files.keys(), ...backend.files.values()].join('\n')

describe('Claude Code under the trust layer guard', () => {
  it('puts the trust host on the allowlist with the key on the firewall', async () => {
    const harness = harnessRegistry(TRUST)['claude-code']!()
    expect(harness.toolGuarded).toBe(true)
    expect(await harness.egress()).toEqual([
      { domain: 'api.anthropic.com', headers: { 'x-api-key': 'sk-ant-test' } },
      { domain: 'app.getloopscale.com', headers: { authorization: `Bearer ${KEY}` } },
    ])
    expect(JSON.stringify(await harness.egress())).not.toContain(MAIN_KEY)
  })

  it("refuses to start Claude Code with the trust layer on and no guard key, never using the factory's key", () => {
    const noGuardKey = { ...TRUST, FACTORY_TRUST_GUARD_TOKEN: undefined }
    expect(() => harnessRegistry(noGuardKey)['claude-code']!()).toThrow(
      /trust layer is on, so FACTORY_TRUST_GUARD_TOKEN must be set/,
    )
  })

  it('installs the trust guard plugin on every pass, with no role and no skill too', async () => {
    const harness = harnessRegistry(TRUST)['claude-code']!()
    for (const role of ['builder', undefined] as const) {
      const backend = sandbox()
      await harness.run(backend, {
        prompt: 'P',
        cwd: '/work',
        timeoutMs: 5,
        ...(role ? { role } : {}),
      })
      const hooks = JSON.parse(backend.files.get(`${TOOL_GUARD_DIR}/hooks/hooks.json`)!)
      expect(Object.keys(hooks.hooks)).toEqual(['PreToolUse', 'PostToolUse'])
      const config = JSON.parse(backend.files.get(`${TOOL_GUARD_DIR}/guard.json`)!)
      expect(config.url).toBe('https://app.getloopscale.com/v1/trust/guard')
      expect(config.log).toMatch(/^\/tmp\/factory-tool-guard-[0-9a-f-]+\.jsonl$/)
      const launch = backend.commands.find((c) => c.includes('claude -p'))!
      expect(launch).toContain(`--plugin-dir ${TOOL_GUARD_DIR}`)
    }
  })

  it('writes no loopscale_live_ value into the sandbox', async () => {
    const harness = harnessRegistry(TRUST)['claude-code']!()
    const backend = sandbox()
    await harness.run(backend, { prompt: 'P', cwd: '/work', timeoutMs: 5, role: 'reviewer' })
    await harness.resume!(backend, '019a0000-0000-7000-8000-000000000001', {
      prompt: 'again',
      cwd: '/work',
      timeoutMs: 5,
    })
    expect(inside(backend)).not.toContain('loopscale_live_')
    expect(inside(backend)).not.toContain(KEY)
  })

  it('reports blocked and modified counts from the decision log, and removes it', async () => {
    const log = [
      {
        direction: 'tool_input',
        tool: 'Bash',
        decision: 'blocked',
        reason: 'Blocked by the trust layer: rm',
      },
      { direction: 'tool_output', tool: 'Bash', decision: 'modified', reason: 'credential-mask' },
      { direction: 'tool_output', tool: 'Read', decision: 'modified', reason: 'credential-mask' },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n')
    const backend = sandbox(log)
    const result = await harnessRegistry(TRUST)['claude-code']!().run(backend, {
      prompt: 'P',
      cwd: '/work',
      timeoutMs: 5,
    })
    expect(result.ok).toBe(true)
    expect(result.toolGuard).toEqual({
      blocked: 1,
      modified: 2,
      unreachable: 0,
      blocks: [{ tool: 'Bash', reason: 'Blocked by the trust layer: rm' }],
    })
    expect(backend.commands.at(-1)).toMatch(/rm -f \/tmp\/factory-tool-guard-/)
  })

  it('fails the pass naming the trust layer when its decision log cannot be read, rather than count nothing', async () => {
    const run = harnessRegistry(TRUST)['claude-code']!().run(sandbox('', 1), {
      prompt: 'P',
      cwd: '/work',
      timeoutMs: 5,
    })
    await expect(run).rejects.toThrow(/trust layer's decisions for the pass could not be read/)
  })

  it('installs nothing with trust off, and leaves the egress as it was', async () => {
    expect(toolGuardOf({})).toBeUndefined()
    const harness = harnessRegistry({ ANTHROPIC_API_KEY: 'sk-ant-test' })['claude-code']!()
    expect(harness.toolGuarded).toBe(false)
    expect(await harness.egress()).toEqual([
      { domain: 'api.anthropic.com', headers: { 'x-api-key': 'sk-ant-test' } },
    ])
    const backend = sandbox()
    const result = await harness.run(backend, { prompt: 'P', cwd: '/work', timeoutMs: 5 })
    expect(result.toolGuard).toBeUndefined()
    expect(inside(backend)).not.toContain(TOOL_GUARD_DIR)
  })

  it('leaves Codex and LoopCode unguarded', () => {
    const registry = harnessRegistry({
      ...TRUST,
      OPENROUTER_API_KEY: 'sk-or-v1-x',
    })
    expect(registry.loopcode!().toolGuarded ?? false).toBe(false)
    expect(claudeCodeHarness({ kind: 'api-key', secret: 'k' }).toolGuarded).toBe(false)
  })
})
