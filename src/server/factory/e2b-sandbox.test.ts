import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { saveKey } from './provider-keys'
import {
  ALL_TRAFFIC,
  CommandExitError,
  FileNotFoundError,
  NotFoundError,
  SandboxError,
  SandboxNotRunningError,
  Sandbox,
  SandboxUnreachableError,
  TimeoutError,
} from 'e2b'
import { shellEscapePosix } from 'loopzero-agents/sandbox'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BROWSER_ENV,
  E2BBackend,
  envFor,
  e2bMaxSessionMs,
  e2bSandboxLimit,
  e2bSandboxProvider,
  networkFor,
  SANDBOX_ENV,
  sandboxOptions,
  templateFor,
  templateTagExists,
  UPLOAD_BATCH,
} from './e2b-sandbox'
import { E2B_BROWSER_TEMPLATE, E2B_GO_TEMPLATE, E2B_TEMPLATE } from './e2b-template'
import { THIS_PROCESS, withLease } from './sandbox-lease'

const spec = (egress: { domain: string; headers?: Record<string, string> }[]) => ({
  egress,
  timeoutMs: 60_000,
})

describe('networkFor', () => {
  it('allows only the listed domains and denies everything else', () => {
    const net = networkFor(spec([{ domain: 'github.com' }, { domain: 'registry.npmjs.org' }]))
    expect(net.allowOut).toEqual(['github.com', 'registry.npmjs.org'])
    expect(net.denyOut).toEqual([ALL_TRAFFIC])
  })

  it('attaches a rule headers outside the sandbox, and only to that domain', () => {
    const net = networkFor(
      spec([
        { domain: 'api.github.com', headers: { authorization: 'token t' } },
        { domain: 'x.dev' },
      ]),
    )
    expect(net.rules).toEqual({
      'api.github.com': [{ transform: { headers: { authorization: 'token t' } } }],
    })
  })
})

describe('e2bMaxSessionMs', () => {
  it('is the free plan hour unless a positive number says otherwise', () => {
    expect(e2bMaxSessionMs({})).toBe(60 * 60_000)
    expect(e2bMaxSessionMs({ E2B_MAX_SESSION_MS: 'soon' })).toBe(60 * 60_000)
    expect(e2bMaxSessionMs({ E2B_MAX_SESSION_MS: '0' })).toBe(60 * 60_000)
    expect(e2bMaxSessionMs({ E2B_MAX_SESSION_MS: '7200000' })).toBe(7_200_000)
  })
})

describe('the sandbox environment', () => {
  it('builds native modules against the headers in the image, since nodejs.org is not allowed', () => {
    expect(SANDBOX_ENV.npm_config_nodedir).toBe('/usr/local')
  })

  it('makes Node trust the egress proxy that attaches credentials', () => {
    expect(SANDBOX_ENV.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/certs/ca-certificates.crt')
  })
})

type Run = (command: string, opts: Record<string, unknown>) => Promise<unknown>
type Connect = (pid: number, opts: Record<string, unknown>) => Promise<unknown>
const PID = 7
/** What E2B throws when the HTTP/2 stream drops while the sandbox still answers its health probe. */
const dropped = () => new SandboxError('2: [unknown] terminated')

/**
 * A fake E2B sandbox. `run` is what waiting on the started command does, `connect` what waiting on a reattached
 * one does, and `files` are the files the command left in its output directory, by name.
 */
const backendThat = (
  run: Run,
  more: {
    connect?: Connect
    files?: Record<string, string>
    write?: (...args: unknown[]) => Promise<unknown>
  } = {},
) => {
  const calls: { command: string; opts: Record<string, unknown> }[] = []
  const connects: { pid: number; opts: Record<string, unknown> }[] = []
  const writes: unknown[][] = []
  const clock = { now: 1_000_000, slept: [] as number[] }
  const { connect = async () => ({}), files = {}, write = async () => ({}) } = more
  const fake = {
    commands: {
      run: async (command: string, opts: Record<string, unknown>) => {
        calls.push({ command, opts })
        return { pid: PID, wait: () => run(command, opts) }
      },
      connect: async (pid: number, opts: Record<string, unknown>) => {
        connects.push({ pid, opts })
        return { pid, wait: () => connect(pid, opts) }
      },
    },
    files: {
      write: (...args: unknown[]) => (writes.push(args), write(...args)),
      read: async (path: string) => {
        const content = files[path.slice(path.lastIndexOf('/') + 1)]
        if (content === undefined) throw new FileNotFoundError(`${path} not found`)
        return content
      },
    },
  }
  const timing = {
    now: () => clock.now,
    sleep: async (ms: number) => {
      clock.slept.push(ms)
      clock.now += ms
    },
  }
  return { backend: new E2BBackend(fake as never, timing), calls, connects, writes, clock }
}

describe('E2BBackend', () => {
  it('runs as the image user in the work directory and returns the output', async () => {
    const { backend, calls } = backendThat(async () => ({
      stdout: 'ok\n',
      stderr: '',
      exitCode: 0,
    }))
    expect(await backend.execute('echo ok', { timeoutMs: 5_000 })).toEqual({
      stdout: 'ok\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    })
    expect(calls[0]?.opts).toMatchObject({
      user: 'node',
      cwd: '/work',
      timeoutMs: 5_000,
      background: true,
    })
  })

  it('returns the real exit code of a command that fails, which E2B throws for', async () => {
    const failed = new CommandExitError({ stdout: 'o', stderr: 'e', exitCode: 3, error: 'exit 3' })
    const { backend } = backendThat(async () => Promise.reject(failed))
    expect(await backend.execute('false')).toEqual({
      stdout: 'o',
      stderr: 'e',
      exitCode: 3,
      timedOut: false,
    })
  })

  it('reports a command that ran out of time as exit 124', async () => {
    const { backend } = backendThat(async () => Promise.reject(new TimeoutError('deadline')))
    expect(await backend.execute('sleep 9', { timeoutMs: 1_000 })).toMatchObject({
      exitCode: 124,
      timedOut: true,
    })
  })

  it('throws when the sandbox itself is gone, rather than calling it a slow command', async () => {
    const { backend, connects } = backendThat(async () =>
      Promise.reject(new SandboxNotRunningError('stopped')),
    )
    await expect(backend.execute('true')).rejects.toBeInstanceOf(SandboxNotRunningError)
    expect(connects).toHaveLength(0)
  })

  it('throws at once when the sandbox cannot be reached, without reattaching', async () => {
    const { backend, connects } = backendThat(async () =>
      Promise.reject(new SandboxUnreachableError('no answer')),
    )
    await expect(backend.execute('true')).rejects.toBeInstanceOf(SandboxUnreachableError)
    expect(connects).toHaveLength(0)
  })

  it('hands the output over line by line while a command runs', async () => {
    const { backend } = backendThat(async (_command, opts) => {
      const onStdout = opts.onStdout as (chunk: string) => void
      onStdout('one\ntw')
      onStdout('o\n')
      return { stdout: 'one\ntwo\n', stderr: '', exitCode: 0 }
    })
    const lines: string[] = []
    await backend.executeStreaming('agent', { onStdoutLine: (line) => lines.push(line) })
    expect(lines).toEqual(['one', 'two'])
  })

  it('removes a file before writing it again, which E2B refuses to overwrite in /tmp', async () => {
    const { backend, calls, writes } = backendThat(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }))
    await backend.uploadFile("/tmp/factory prompt's.md", 'again')
    const rm = `rm -f -- ${shellEscapePosix("/tmp/factory prompt's.md")}`
    expect(calls[0]?.command).toContain(shellEscapePosix(rm))
    expect(writes).toHaveLength(1)
  })

  it('writes a file as the image user, text or bytes', async () => {
    const { backend, writes } = backendThat(async () => ({ stdout: '', stderr: '', exitCode: 0 }))
    await backend.uploadFile('/work/a.txt', 'hi')
    await backend.uploadFile('/work/b.bin', Buffer.from([1, 2]))
    expect(writes[0]).toEqual(['/work/a.txt', 'hi', { user: 'node' }])
    expect(new Uint8Array(writes[1]?.[1] as ArrayBuffer)).toEqual(new Uint8Array([1, 2]))
  })
})

describe('E2BBackend writing many files', () => {
  it('writes them as the image user in one request, with no command per file', async () => {
    const { backend, calls, writes } = backendThat(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }))
    await backend.uploadFiles([
      { path: '/tmp/k/a.md', content: 'a' },
      { path: '/tmp/k/b/c.bin', content: Buffer.from([1, 2]) },
    ])
    expect(calls).toEqual([])
    expect(writes).toHaveLength(1)
    const [entries, opts] = writes[0] as [{ path: string; data: unknown }[], unknown]
    expect(opts).toEqual({ user: 'node' })
    expect(entries.map((entry) => entry.path)).toEqual(['/tmp/k/a.md', '/tmp/k/b/c.bin'])
    expect(entries[0]?.data).toBe('a')
    expect(new Uint8Array(entries[1]?.data as ArrayBuffer)).toEqual(new Uint8Array([1, 2]))
  })

  it('splits a large set into requests of at most UPLOAD_BATCH files, in order', async () => {
    const { backend, writes } = backendThat(async () => ({ stdout: '', stderr: '', exitCode: 0 }))
    const files = Array.from({ length: UPLOAD_BATCH * 2 + 1 }, (_, i) => ({
      path: `/tmp/k/${i}.md`,
      content: String(i),
    }))
    await backend.uploadFiles(files)
    const sizes = writes.map((args) => (args[0] as unknown[]).length)
    expect(sizes).toEqual([UPLOAD_BATCH, UPLOAD_BATCH, 1])
    const paths = writes.flatMap((args) => (args[0] as { path: string }[]).map((e) => e.path))
    expect(paths).toEqual(files.map((file) => file.path))
  })

  it('makes no request for no files', async () => {
    const { backend, writes } = backendThat(async () => ({ stdout: '', stderr: '', exitCode: 0 }))
    await backend.uploadFiles([])
    expect(writes).toEqual([])
  })
})

describe('E2BBackend after the stream to a running command drops', () => {
  it('reattaches and returns the real exit code and the whole output of the command', async () => {
    const full = '{"type":"start"}\n{"type":"result"}\n'
    const { backend, connects } = backendThat(async () => Promise.reject(dropped()), {
      connect: async () =>
        Promise.reject(
          new CommandExitError({ stdout: '{"type":"result"}\n', stderr: '', exitCode: 3 }),
        ),
      files: { stdout: full, stderr: 'warn\n', exit: '3\n' },
    })
    expect(await backend.execute('claude -p', { timeoutMs: 60_000 })).toEqual({
      stdout: full,
      stderr: 'warn\n',
      exitCode: 3,
      timedOut: false,
    })
    expect(connects.map((c) => c.pid)).toEqual([PID])
  })

  it('reads the exit code the command left when it ended before the reattach', async () => {
    const { backend } = backendThat(async () => Promise.reject(dropped()), {
      connect: async () => Promise.reject(new NotFoundError('process with pid 7 not found')),
      files: { stdout: 'all of it', stderr: '', exit: '0' },
    })
    expect(await backend.execute('npm test')).toEqual({
      stdout: 'all of it',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    })
  })

  it('hands a watcher the lines it missed, after the ones it already had', async () => {
    const { backend } = backendThat(
      async (_command, opts) => {
        ;(opts.onStdout as (chunk: string) => void)('one\ntw')
        throw dropped()
      },
      {
        connect: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
        files: { stdout: 'one\ntwo\nthree\n', stderr: '', exit: '0' },
      },
    )
    const lines: string[] = []
    await backend.executeStreaming('agent', { onStdoutLine: (line) => lines.push(line) })
    expect(lines).toEqual(['one', 'two', 'three'])
  })

  it('fails naming the pid and the last error when reattaching keeps failing, within the timeout', async () => {
    const { backend, clock, connects } = backendThat(async () => Promise.reject(dropped()), {
      connect: async () => Promise.reject(dropped()),
    })
    const start = clock.now
    const failure = backend.execute('claude -p', { timeoutMs: 60_000 })
    await expect(failure).rejects.toThrow(/pid 7/)
    await expect(failure).rejects.toThrow(/2: \[unknown\] terminated/)
    expect(connects.length).toBeGreaterThan(1)
    expect(clock.now - start).toBeLessThanOrEqual(60_000)
  })

  it('gives each reattach only the time the command has left', async () => {
    const { backend, connects, clock } = backendThat(async () => Promise.reject(dropped()), {
      connect: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      files: { stdout: '', stderr: '', exit: '0' },
    })
    await backend.execute('true', { timeoutMs: 60_000 })
    expect(connects[0]?.opts.timeoutMs).toBe(60_000 - (clock.slept[0] ?? 0))
  })

  it('still fails at once when the sandbox stopped', async () => {
    const { backend, connects } = backendThat(async () => Promise.reject(dropped()), {
      connect: async () => Promise.reject(new SandboxNotRunningError('stopped')),
    })
    await expect(backend.execute('true')).rejects.toBeInstanceOf(SandboxNotRunningError)
    expect(connects).toHaveLength(1)
  })

  it('reports a reattached command that runs out of time as exit 124, as before', async () => {
    const { backend } = backendThat(async () => Promise.reject(dropped()), {
      connect: async () => Promise.reject(new TimeoutError('deadline')),
    })
    expect(await backend.execute('sleep 99', { timeoutMs: 5_000 })).toMatchObject({
      exitCode: 124,
      timedOut: true,
    })
  })

  it('fails loudly when the command is gone and left no exit code', async () => {
    const { backend } = backendThat(async () => Promise.reject(dropped()), {
      connect: async () => Promise.reject(new NotFoundError('process with pid 7 not found')),
      files: { stdout: 'partial', stderr: '' },
    })
    await expect(backend.execute('true')).rejects.toThrow(/pid 7.*exit code/)
  })

  it('does not reattach on another error E2B has no class for', async () => {
    const { backend, connects } = backendThat(async () =>
      Promise.reject(new SandboxError('2: [unknown] something else')),
    )
    await expect(backend.execute('true')).rejects.toThrow('something else')
    expect(connects).toHaveLength(0)
  })
})

describe('the go image', () => {
  it('starts from its own template, with the environment of the default one', () => {
    expect(templateFor('go')).toBe(E2B_GO_TEMPLATE)
    expect(templateFor('browser')).toBe(E2B_BROWSER_TEMPLATE)
    expect(templateFor()).toBe(E2B_TEMPLATE)
    expect(envFor('go')).toEqual(SANDBOX_ENV)
  })
})

describe('the browser image', () => {
  it('adds the variables its Dockerfile sets, and only for it', () => {
    expect(envFor('browser')).toMatchObject({ ...SANDBOX_ENV, ...BROWSER_ENV })
    expect(envFor('browser').PUPPETEER_SKIP_DOWNLOAD).toBe('1')
    expect(envFor()).toEqual(SANDBOX_ENV)
    expect(sandboxOptions({ ...spec([]), image: 'browser' }).envs.CHROME_BIN).toBe(
      '/usr/bin/chromium',
    )
    expect(sandboxOptions(spec([])).envs).toEqual(SANDBOX_ENV)
  })

  it('reaches a terminal of a browser sandbox', async () => {
    const created: { envs: Record<string, string> }[] = []
    const pty = {
      create: async (o: { envs: Record<string, string> }) => {
        created.push(o)
        return { wait: () => new Promise(() => {}), pid: 1 }
      },
      sendInput: async () => {},
      resize: async () => {},
      kill: async () => true,
    }
    const backend = new E2BBackend(
      { commands: {}, files: {}, pty } as never,
      undefined,
      envFor('browser'),
    )
    await backend.openTerminal('true', { cols: 80, rows: 24 })
    expect(created[0]!.envs.CHROME_BIN).toBe('/usr/bin/chromium')
  })
})

describe('templateTagExists', () => {
  const error = (statusCode: number) =>
    Object.assign(new Error(`${statusCode}: no`), { statusCode })

  it('is true when the tag is on the template, and false when it is not', async () => {
    const getTags = vi.fn(async () => [{ tag: 'default' }, { tag: '1' }])
    expect(await templateTagExists('loopfactory-sandbox-browser:1', getTags)).toBe(true)
    expect(getTags).toHaveBeenCalledWith('loopfactory-sandbox-browser')
    expect(await templateTagExists('loopfactory-sandbox-browser:2', getTags)).toBe(false)
  })

  it('is false for a template that is not there', async () => {
    const missing = async () => {
      throw error(404)
    }
    expect(await templateTagExists('loopfactory-sandbox-browser:1', missing)).toBe(false)
  })

  it('throws for a refusal or a failure, so it is not said to exist or to be missing', async () => {
    for (const code of [401, 403, 500]) {
      const failing = async () => {
        throw error(code)
      }
      await expect(templateTagExists('loopfactory-sandbox-browser:1', failing)).rejects.toThrow()
    }
  })
})

describe('sandboxOptions', () => {
  it('sends the owner as metadata, with the host that created the sandbox', () => {
    const options = sandboxOptions(
      { ...spec([{ domain: 'github.com' }]), owner: { owner: 'task', taskId: 7, run: 'abc' } },
      { E2B_API_KEY: 'k' },
    )
    expect(options.metadata).toMatchObject({
      app: 'loopfactory',
      owner: 'task',
      taskId: '7',
      run: 'abc',
    })
    expect(options.metadata).toMatchObject({ host: THIS_PROCESS.host, lease: THIS_PROCESS.lease })
    expect(options.apiKey).toBe('k')
  })

  it('names an evaluation and a proof the same way', () => {
    const eval_ = sandboxOptions({
      ...spec([{ domain: 'a.dev' }]),
      owner: { owner: 'eval', caseId: 'c1', runId: 'r1' },
    })
    expect(eval_.metadata).toMatchObject({ owner: 'eval', caseId: 'c1', runId: 'r1' })
    const proof = sandboxOptions({
      ...spec([{ domain: 'a.dev' }]),
      owner: { owner: 'prove-checks', repository: 'a/b' },
    })
    expect(proof.metadata).toMatchObject({ owner: 'prove-checks', repository: 'a/b' })
  })

  it('limits the account to 10 sandboxes unless the plan says more', () => {
    expect(e2bSandboxLimit({})).toBe(10)
    expect(e2bSandboxLimit({ E2B_MAX_SANDBOXES: '100' })).toBe(100)
  })
})

describe('an E2B terminal', () => {
  function fakePty() {
    const sent: string[] = []
    const resized: { cols: number; rows: number }[] = []
    const killed: number[] = []
    let finish!: () => void
    const handle = {
      pid: 42,
      wait: () =>
        new Promise((_, fail) => {
          finish = () =>
            fail(new CommandExitError({ exitCode: 3, error: 'x', stdout: '', stderr: '' }))
        }),
    }
    let onData!: (b: Uint8Array) => void
    const created: Record<string, unknown>[] = []
    const pty = {
      create: async (opts: { onData: typeof onData } & Record<string, unknown>) => {
        onData = opts.onData
        created.push(opts)
        return handle
      },
      sendInput: async (_pid: number, data: Uint8Array) => {
        sent.push(new TextDecoder().decode(data))
      },
      resize: async (_pid: number, size: { cols: number; rows: number }) => {
        resized.push(size)
      },
      kill: async (pid: number) => {
        killed.push(pid)
        finish()
        return true
      },
    }
    return {
      pty,
      sent,
      resized,
      killed,
      created,
      print: (t: string) => onData(new TextEncoder().encode(t)),
    }
  }

  it('execs the quoted command in a pty, relays bytes, resizes and kills it', async () => {
    const f = fakePty()
    const backend = new E2BBackend({ commands: {}, files: {}, pty: f.pty } as never)
    const term = await backend.openTerminal("claude --resume 'a b'", {
      cols: 100,
      rows: 30,
      cwd: '/work/r',
    })
    expect(f.created[0]).toMatchObject({ cols: 100, rows: 30, cwd: '/work/r', user: 'node' })
    expect(f.sent[0]).toBe(`exec sh -c ${shellEscapePosix("claude --resume 'a b'")}\n`)

    const seen: string[] = []
    term.onData((d) => seen.push(Buffer.from(d).toString()))
    f.print('hi')
    expect(seen).toEqual(['hi'])
    term.write('ls\n')
    await term.resize(120, 40)
    expect(f.sent.at(-1)).toBe('ls\n')
    expect(f.resized).toEqual([{ cols: 120, rows: 40 }])

    await term.kill()
    expect(f.killed).toEqual([42])
    expect(await term.wait()).toEqual({ exitCode: 3 })
    await term.kill()
    expect(f.killed).toEqual([42])
  })

  it('says so when the sandbox has no pseudo-terminal', async () => {
    const backend = new E2BBackend({ commands: {}, files: {} } as never)
    await expect(backend.openTerminal('x', { cols: 1, rows: 1 })).rejects.toThrow(
      /no pseudo-terminal/,
    )
  })
})

describe('a sandbox restored from a snapshot', () => {
  afterEach(() => vi.restoreAllMocks())

  const restored = async () => {
    const fake = {
      sandboxId: 'sbx-1',
      kill: vi.fn(async () => true),
      createSnapshot: vi.fn(async () => ({ snapshotId: 'snap-new' })),
    }
    vi.spyOn(Sandbox, 'create').mockResolvedValue(fake as never)
    const deleted = vi.spyOn(Sandbox, 'deleteSnapshot').mockResolvedValue(true as never)
    const provider = e2bSandboxProvider({ E2B_API_KEY: 'k' })
    const sandbox = await provider.restore!('snap-old', { egress: [], timeoutMs: 60_000 })
    return { provider, sandbox, deleted, fake }
  }

  it('keeps that snapshot while it runs when a renewal asks for its deletion (#1213)', async () => {
    const { provider, sandbox, deleted } = await restored()
    // The provider the factory holds is wrapped by its lease, as `sandboxProviderFromEnv` makes it.
    await withLease(provider, async () => {}).deleteSnapshot!('snap-old')
    expect(deleted).not.toHaveBeenCalled()
    await sandbox.stop()
    expect(deleted).toHaveBeenCalledWith('snap-old', { apiKey: 'k' })
  })

  it('frees that snapshot when it stops', async () => {
    const { sandbox, deleted, fake } = await restored()
    await sandbox.stop()
    expect(fake.kill).toHaveBeenCalled()
    expect(deleted).toHaveBeenCalledWith('snap-old', { apiKey: 'k' })
  })

  it('frees that snapshot once a new one is taken', async () => {
    const { sandbox, deleted } = await restored()
    await expect(sandbox.snapshot!()).resolves.toBe('snap-new')
    expect(deleted).toHaveBeenCalledWith('snap-old', { apiKey: 'k' })
  })

  it('keeps that snapshot on a stop that says so, and lets it be deleted afterwards', async () => {
    const { provider, sandbox, deleted, fake } = await restored()
    await sandbox.stop({ keepOrigin: true })
    expect(fake.kill).toHaveBeenCalled()
    expect(deleted).not.toHaveBeenCalled()
    await provider.deleteSnapshot!('snap-old')
    expect(deleted).toHaveBeenCalledWith('snap-old', { apiKey: 'k' })
  })
})

describe('the delete of a snapshot', () => {
  afterEach(() => vi.restoreAllMocks())

  it('takes a snapshot E2B no longer has as deleted, and passes any other failure on', async () => {
    const deleted = vi.spyOn(Sandbox, 'deleteSnapshot').mockResolvedValueOnce(false)
    const provider = e2bSandboxProvider({ E2B_API_KEY: 'k' })
    await expect(provider.deleteSnapshot!('snap-gone')).resolves.toBeUndefined()
    expect(deleted).toHaveBeenCalledWith('snap-gone', { apiKey: 'k' })

    deleted.mockRejectedValueOnce(new SandboxError('server error'))
    await expect(provider.deleteSnapshot!('snap-x')).rejects.toBeInstanceOf(SandboxError)
  })
})

describe('the snapshots E2B lists', () => {
  afterEach(() => vi.restoreAllMocks())

  it('are read from every page with the API key, with no creation time or size E2B does not give', async () => {
    const pages = [
      [{ snapshotId: 'snap-a', names: ['p/snap-a:latest'] }],
      [{ snapshotId: 'snap-b', names: [] }],
    ]
    const paginator = {
      get hasNext() {
        return pages.length > 0
      },
      nextItems: vi.fn(async () => pages.shift()!),
    }
    const list = vi.spyOn(Sandbox, 'listSnapshots').mockReturnValue(paginator as never)
    const found = await e2bSandboxProvider({ E2B_API_KEY: 'k' }).listSnapshots!()
    expect(list).toHaveBeenCalledWith({ apiKey: 'k' })
    expect(found).toEqual([{ id: 'snap-a' }, { id: 'snap-b' }])
  })

  it('fail when E2B cannot be asked, so the supervisor resolves nothing on a blind pass', async () => {
    vi.spyOn(Sandbox, 'listSnapshots').mockReturnValue({
      hasNext: true,
      nextItems: async () => {
        throw new Error('unauthorized')
      },
    } as never)
    await expect(e2bSandboxProvider({ E2B_API_KEY: 'k' }).listSnapshots!()).rejects.toThrow(
      'unauthorized',
    )
  })
})

it('uses the current team on each call from an existing E2B provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2b-keys-'))
  const env = { FACTORY_PROVIDER_KEYS_DIR: dir, E2B_API_KEY: 'original' }
  const provider = e2bSandboxProvider(env)
  const create = vi.spyOn(Sandbox, 'create').mockResolvedValue({ sandboxId: 'sandbox' } as never)
  try {
    await provider.create(spec([]))
    saveKey('e2b', 'replacement', env)
    await provider.create(spec([]))
    expect(create.mock.calls.map((args) => (args[1] as { apiKey: string }).apiKey)).toEqual([
      'original',
      'replacement',
    ])
    expect(sandboxOptions(spec([]), env).envs).not.toHaveProperty('E2B_API_KEY')
  } finally {
    create.mockRestore()
    rmSync(dir, { recursive: true })
  }
})
