import { describe, expect, it } from 'vitest'

import { FakeSandbox } from './fake-sandbox'
import {
  assertIsolated,
  createIsolatedSandbox,
  imageEgress,
  IsolationRefused,
  missingSnapshot,
  restoreIsolatedSandbox,
} from './sandbox'

const ok = { timeoutMs: 60_000, egress: [{ domain: 'github.com' }] }

describe('assertIsolated', () => {
  it('accepts an explicit list of domains', () => {
    expect(() =>
      assertIsolated({
        ...ok,
        egress: [
          { domain: 'github.com' },
          { domain: '*.npmjs.org' },
          { domain: 'api.anthropic.com' },
        ],
      }),
    ).not.toThrow()
  })

  it.each([
    ['an empty allowlist', { ...ok, egress: [] }, /allowlist is empty/],
    ['a catch-all', { ...ok, egress: [{ domain: '*' }] }, /not an allowed destination/],
    ['an IP address', { ...ok, egress: [{ domain: '10.0.0.1' }] }, /not an allowed destination/],
    ['a bare hostname', { ...ok, egress: [{ domain: 'localhost' }] }, /not an allowed destination/],
    ['a URL', { ...ok, egress: [{ domain: 'https://github.com' }] }, /not an allowed destination/],
    ['no timeout', { ...ok, timeoutMs: 0 }, /no timeout/],
  ])('refuses %s', (_name, spec, message) => {
    expect(() => assertIsolated(spec)).toThrow(IsolationRefused)
    expect(() => assertIsolated(spec)).toThrow(message)
  })
})

describe('createIsolatedSandbox', () => {
  it('never reaches the provider when the spec is refused', async () => {
    const provider = new FakeSandbox()
    await expect(
      createIsolatedSandbox(provider, { ...ok, egress: [{ domain: '*' }] }),
    ).rejects.toThrow(IsolationRefused)
    expect(provider.specs).toHaveLength(0)
  })

  it('hands a valid spec to the provider', async () => {
    const provider = new FakeSandbox()
    await createIsolatedSandbox(provider, ok)
    expect(provider.specs).toEqual([ok])
  })

  it('waits for a free slot while the provider refuses for its concurrent limit', async () => {
    const provider = new FakeSandbox()
    const create = provider.create.bind(provider)
    let refusals = 2
    provider.create = (spec) =>
      refusals-- > 0
        ? Promise.reject(
            new Error('You have reached the maximum number of concurrent E2B sandboxes (10)'),
          )
        : create(spec)
    const waits: number[] = []

    await createIsolatedSandbox(provider, ok, { sleep: async (ms) => void waits.push(ms) })

    expect(provider.specs).toEqual([ok])
    expect(waits).toHaveLength(2)
  })

  it('throws any other refusal at once', async () => {
    const provider = new FakeSandbox()
    provider.create = () => Promise.reject(new Error('401 unauthorized'))
    const waits: number[] = []

    await expect(
      createIsolatedSandbox(provider, ok, { sleep: async (ms) => void waits.push(ms) }),
    ).rejects.toThrow('401 unauthorized')
    expect(waits).toHaveLength(0)
  })
})

describe('restoreIsolatedSandbox', () => {
  it('waits for a free slot while the provider refuses the restore for its concurrent limit', async () => {
    const provider = new FakeSandbox()
    const restore = provider.restore.bind(provider)
    let refusals = 2
    provider.restore = (snapshotId, spec) =>
      refusals-- > 0
        ? Promise.reject(
            new Error('You have reached the maximum number of concurrent E2B sandboxes (10)'),
          )
        : restore(snapshotId, spec)
    const waits: number[] = []

    await restoreIsolatedSandbox(provider, 'snap-1', ok, {
      sleep: async (ms) => void waits.push(ms),
    })

    expect(provider.restored).toEqual(['snap-1'])
    expect(waits).toHaveLength(2)
  })

  it('throws any other refusal of the restore at once', async () => {
    const provider = new FakeSandbox()
    provider.restore = () => Promise.reject(new Error('404 snapshot not found'))
    const waits: number[] = []

    await expect(
      restoreIsolatedSandbox(provider, 'snap-1', ok, { sleep: async (ms) => void waits.push(ms) }),
    ).rejects.toThrow('404 snapshot not found')
    expect(waits).toHaveLength(0)
  })
})

describe('terminals', () => {
  it('tells a backend that opens a terminal from one that does not', async () => {
    const { terminals } = await import('./sandbox')
    expect(terminals(new FakeSandbox().backend)).toBe(false)
    expect(terminals(new FakeSandbox(undefined, { terminal: true }).backend)).toBe(true)
  })

  it('echoes what is written to the in-memory terminal and ends when told to exit', async () => {
    const { terminals } = await import('./sandbox')
    const { backend } = await new FakeSandbox(undefined, { terminal: true }).create(ok)
    if (!terminals(backend)) throw new Error('no terminal')
    const term = await backend.openTerminal('echo', { cols: 80, rows: 24 })
    const seen: string[] = []
    term.onData((d) => seen.push(Buffer.from(d).toString()))
    term.write('echo hi\n')
    expect(seen).toEqual(['echo hi\n'])
    await term.resize(100, 30)
    term.write('exit\n')
    expect(await term.wait()).toEqual({ exitCode: 0 })
  })
})

describe('missingSnapshot', () => {
  it('recognises missing templates and structured restore refusals', () => {
    expect(missingSnapshot(new Error("404: template '7ljy02fqjg4j94y4kiul' not found"))).toBe(true)
    expect(missingSnapshot({ statusCode: 404 })).toBe(true)
    expect(missingSnapshot({ status: 404 })).toBe(true)
    expect(missingSnapshot({ response: { status: 404 } })).toBe(true)
  })

  it('leaves other provider failures alone', () => {
    expect(missingSnapshot(new Error('404: unrelated endpoint not found'))).toBe(false)
    expect(missingSnapshot(new Error('403: team is blocked: credit_exhausted'))).toBe(false)
    expect(missingSnapshot({ statusCode: 503 })).toBe(false)
    expect(missingSnapshot(null)).toBe(false)
  })
})

describe('imageEgress', () => {
  it('lets the go image reach the Go module proxies and checksum database, with no credential', () => {
    const rules = imageEgress('go')
    expect(rules).toEqual([
      { domain: 'proxy.golang.org' },
      { domain: 'goproxy.cn' },
      { domain: 'sum.golang.org' },
    ])
    expect(rules.every((rule) => rule.headers === undefined)).toBe(true)
  })

  it('never lets the go image reach storage.googleapis.com, which is all of Google Cloud Storage', () => {
    expect(imageEgress('go').map((rule) => rule.domain)).not.toContain('storage.googleapis.com')
  })

  it('adds nothing for the other images', () => {
    expect(imageEgress(undefined)).toEqual([])
    expect(imageEgress('default')).toEqual([])
    expect(imageEgress('browser')).toEqual([])
  })
})
