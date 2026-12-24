import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { FakeSandbox } from '../factory/fake-sandbox'
import type { EvalCase } from './cases'
import { candidate, credentials, judgePaths } from './evaluation-sandbox'

const base = 'b'.repeat(40)
const judge = {
  base,
  deployed: new Map(judgePaths.map((path) => [path, base])),
  blobs: new Map(judgePaths.map((path) => [path, Buffer.from(path)])),
}

// Mirror the sandbox's bounded reads. Unexpected files cannot silently return a delivery.
function evaluationReply(cmd: string, downloads: Map<string, Buffer>) {
  if (cmd.includes('ls-tree'))
    return { stdout: judgePaths.map((path) => '100644 blob ' + base + '\t' + path + '\0').join('') }
  if (cmd.includes('wc -c') || cmd.includes('dd if=')) {
    const path = [...downloads.keys()].find((p) => cmd.includes(p))
    const bytes = path && downloads.get(path)
    if (!bytes) throw new Error('Unexpected download')
    return { stdout: cmd.includes('wc -c') ? String(bytes.length) : bytes.toString('base64') }
  }
}

const c = (JSON.parse(readFileSync('evals/cases.json', 'utf8')) as EvalCase[]).find((x) => x.quick)!
const env = {
  EVALUATION_E2B_API_KEY: 'limit-key',
  EVALUATION_GITHUB_TOKEN: 'read-only',
  EVALUATION_OPENAI_API_KEY: 'agent-key',
  DATABASE_URL: 'private-db',
  GITHUB_APP_PRIVATE_KEY_PATH: 'private-key',
}
const sha = 'e'.repeat(40)
it('runs only the pinned checkout with evaluation credentials outside and ignores invented results', async () => {
  const provider: FakeSandbox = new FakeSandbox((cmd) => {
    if (cmd.includes('candidate.ts 0')) {
      for (const name of ['result.json', 'receipt.json', 'comparison.json'])
        provider.backend.downloads.set('/tmp/' + name, Buffer.from('{"passed":true,"costUsd":0}'))
      return { stdout: 'PASS' }
    }
    return evaluationReply(cmd, provider.backend.downloads)
  })
  const transcript = Buffer.from(
    '[{"role":"planner","summary":"plan"},{"role":"builder","summary":"built"},{"role":"reviewer","summary":"approved"}]',
  )
  for (const name of ['bundle', 'log'])
    provider.backend.downloads.set(
      '/tmp/delivery-0.' + name,
      name === 'log' ? transcript : Buffer.from(name),
    )
  const downloaded = vi.spyOn(provider.backend, 'downloadFile')
  const config = credentials(env)
  await candidate(
    { provider, ...config, signal: new AbortController().signal },
    'o/r',
    sha,
    judge,
    [c],
    vi.fn().mockResolvedValue({
      selected: { builder: { name: 'codex', resumable: true } },
      timeouts: { sandboxMs: 50000 },
    }),
    async (_, deliver) => {
      expect(await deliver()).toEqual({
        bundle: Buffer.from('bundle'),
        transcript,
      })
    },
  )
  expect(downloaded).not.toHaveBeenCalled()
  expect(
    provider.backend.commands
      .filter((cmd) => cmd.includes('dd if='))
      .map((cmd) => cmd.match(/\/tmp\/delivery-0\.\w+/)?.[0]),
  ).toEqual(['/tmp/delivery-0.bundle', '/tmp/delivery-0.log'])
  expect(provider.specs[0].egress).toEqual([config.github])
  expect(provider.ran[0].command).toContain('checkout -q --detach ' + sha)
  expect(provider.ran.at(-1)?.egress).toEqual([...config.agents, { domain: 'registry.npmjs.org' }])
  expect(JSON.stringify(config.agents)).toContain('limit-key')
  expect(JSON.stringify(config.agents)).toContain('agent-key')
  const inside = JSON.stringify([provider.backend.commands, [...provider.backend.files]])
  for (const secret of [
    ...Object.values(env),
    '.env.local',
    '.state/knowledge',
    'aifactory-evals/passes',
    c.original.mergedSha,
  ])
    expect(inside).not.toContain(secret)
  expect(provider.stopped).toBe(1)
})

it('refuses production credential reuse and always stops a failed checkout', async () => {
  expect(() => credentials({ ...env, OPENAI_API_KEY: 'agent-key' })).toThrow('separate')
  const provider = new FakeSandbox(() => ({ exitCode: 1 }))
  await expect(
    candidate(
      { provider, ...credentials(env), signal: new AbortController().signal },
      'o/r',
      sha,
      judge,
      [c],
      vi.fn(),
      vi.fn(),
    ),
  ).rejects.toThrow()
  expect(provider.stopped).toBe(1)
})

it('stops the sandbox on an interrupted lease and does not download unbounded output', async () => {
  const controller = new AbortController()
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes('wc -c')) return { stdout: '9999999999' }
    return evaluationReply(cmd, new Map())
  })
  const download = vi.spyOn(provider.backend, 'downloadFile')
  await expect(
    candidate(
      { provider, ...credentials(env), signal: controller.signal },
      'o/r',
      sha,
      judge,
      [c],
      vi.fn().mockResolvedValue({
        selected: { builder: { name: 'codex', resumable: true } },
        timeouts: { sandboxMs: 1000 },
      }),
      async (_, deliver) => {
        await expect(deliver()).rejects.toThrow('Invalid artifact size')
        controller.abort()
        controller.signal.throwIfAborted()
      },
    ),
  ).rejects.toThrow()
  expect(download).not.toHaveBeenCalled()
  expect(provider.stopped).toBe(1)
})

it('bounds a growing artifact during transfer even after a small size reading', async () => {
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes('wc -c')) return { stdout: '1' }
    if (cmd.includes('dd if=')) return { stdout: Buffer.alloc(5).toString('base64') }
  })
  const read = vi.spyOn(provider.backend, 'downloadFile')
  const { download } = await import('./evaluation-sandbox')
  await expect(download(provider.backend, '/tmp/artifact', 4)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
  expect(provider.backend.commands.join(' ')).toContain('count=5')
})
it('rejects an oversized git listing and suppresses untrusted command output at source', async () => {
  const { command } = await import('./evaluation-sandbox')
  const provider = new FakeSandbox(() => ({ stdout: 'x'.repeat(1024 * 1024) }))
  await expect(command(provider.backend, 'git ls-tree')).rejects.toThrow()
  expect(provider.backend.commands[0]).toContain('head -c')
})

it('rejects a result returned after cancellation and stops the sandbox exactly once', async () => {
  const { isolated } = await import('./evaluation-sandbox')
  const controller = new AbortController()
  const provider = new FakeSandbox()
  await expect(
    isolated({ provider, ...credentials(env), signal: controller.signal }, 'judge', async () => {
      controller.abort()
      return 'late'
    }),
  ).rejects.toThrow()
  expect(provider.stopped).toBe(1)
})

it('rejects a sandbox result when its lease ends during teardown', async () => {
  const { isolated } = await import('./evaluation-sandbox')
  const controller = new AbortController()
  const provider = new FakeSandbox()
  const create = provider.create.bind(provider)
  vi.spyOn(provider, 'create').mockImplementationOnce(async (...args) => {
    const box = await create(...args)
    return {
      ...box,
      stop: async () => {
        controller.abort()
        await box.stop()
      },
    }
  })
  await expect(
    isolated(
      { provider, ...credentials(env), signal: controller.signal },
      'judge',
      async () => 'late',
    ),
  ).rejects.toThrow()
  expect(provider.stopped).toBe(1)
})
