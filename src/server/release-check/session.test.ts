import { describe, expect, it, vi } from 'vitest'

import type { CodingHarness, HarnessInput, HarnessResult } from '../factory/harness'
import type { IsolatedSandbox, IsolatedSandboxProvider, SandboxSpec } from '../factory/sandbox'

type SandboxBackend = IsolatedSandbox['backend']

import {
  agentWith,
  BROWSER,
  collectShots,
  passEgress,
  prepareBrowser,
  SHOTS_DIR,
  stagingCookie,
  WORK_DIR,
  type SessionDeps,
} from './session'

const ACCESS = { url: 'https://staging.example:8443/', token: 'the-owner-token' }
const signedIn = () =>
  new Response('{"ok":true}', {
    headers: { 'set-cookie': 'loopfactory_panel=sealed; Path=/; HttpOnly; Max-Age=604800' },
  })

/** A provider that records each spec and stop, a harness that answers `result`, and the commands that ran. */
function world(result: Partial<HarnessResult> = {}, fetched: () => Response = signedIn) {
  const specs: SandboxSpec[] = []
  const commands: string[] = []
  const inputs: HarnessInput[] = []
  let stops = 0
  const backend = {
    execute: async (command: string) => {
      commands.push(command)
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  } as unknown as SandboxBackend
  const sandbox: IsolatedSandboxProvider = {
    name: 'fake',
    create: async (spec: SandboxSpec) => {
      specs.push(spec)
      return {
        backend,
        stop: async () => {
          stops += 1
        },
      }
    },
  } as unknown as IsolatedSandboxProvider
  const harness = {
    name: 'fake-agent',
    egress: async () => [{ domain: 'api.provider.example', headers: { 'x-api-key': 'k' } }],
    run: async (_backend: SandboxBackend, input: HarnessInput) => {
      inputs.push(input)
      return { ok: true, summary: '{"passed":true,"observed":"fine"}', ...result }
    },
  } as unknown as CodingHarness
  const fetchImpl = vi.fn(async () => fetched()) as unknown as typeof fetch
  const deps: SessionDeps = { sandbox, harness: () => harness, roundId: 3, fetch: fetchImpl }
  return { deps, specs, commands, inputs, fetchImpl, stops: () => stops }
}

describe('signing in to the staging panel', () => {
  it('posts the token to the login of the panel and keeps only the cookie pair', async () => {
    const { fetchImpl } = world()

    expect(await stagingCookie(ACCESS, fetchImpl)).toBe('loopfactory_panel=sealed')

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]
    expect(String(url)).toBe('https://staging.example:8443/api/panel/login')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ token: 'the-owner-token' })
  })

  it('sends the action header the panel requires of every write, without which it answers 403', async () => {
    const { fetchImpl } = world()

    await stagingCookie(ACCESS, fetchImpl)

    const headers = new Headers(vi.mocked(fetchImpl).mock.calls[0][1]?.headers)
    expect(headers.get('x-loopzero-action')).toBe('1')
  })

  it('says what the panel answered when it refuses, and never the token', async () => {
    const { fetchImpl } = world({}, () => new Response('no', { status: 401 }))

    const error = await stagingCookie(ACCESS, fetchImpl).catch((e: Error) => e)

    expect((error as Error).message).toBe('the staging panel answered 401 to the sign-in')
    expect((error as Error).message).not.toContain('the-owner-token')
  })

  it('refuses a sign-in that set no cookie', async () => {
    const { fetchImpl } = world({}, () => new Response('{"ok":true}'))

    await expect(stagingCookie(ACCESS, fetchImpl)).rejects.toThrow('without a session cookie')
  })
})

describe('what a pass may reach', () => {
  it('signs only the staging host, and leaves GitHub and npm unsigned', () => {
    const agent = [{ domain: 'api.provider.example', headers: { 'x-api-key': 'k' } }]

    expect(passEgress(ACCESS.url, 'loopfactory_panel=sealed', agent)).toEqual([
      { domain: 'staging.example', headers: { cookie: 'loopfactory_panel=sealed' } },
      { domain: 'github.com' },
      { domain: 'registry.npmjs.org' },
      { domain: 'api.provider.example', headers: { 'x-api-key': 'k' } },
    ])
  })
})

describe('the browser a pass starts', () => {
  const recording = (exitCode = 0) => {
    const commands: string[] = []
    const backend = {
      execute: async (command: string) => {
        commands.push(command)
        return { stdout: '', stderr: '', exitCode }
      },
    } as unknown as Parameters<typeof prepareBrowser>[0]
    return { backend, commands }
  }
  const written = (command: string) =>
    Buffer.from(/echo (\S+) \| base64 -d/.exec(command)![1]!, 'base64').toString()

  it('maps the staging host to its address and ignores the firewall certificate', async () => {
    const { backend, commands } = recording()

    await prepareBrowser(backend, 'https://staging.example/work')

    const script = written(commands[0]!)
    expect(script).toContain('getent ahostsv4 staging.example')
    expect(script).toContain('--host-resolver-rules="MAP staging.example $ADDRESS"')
    expect(script).toContain('--ignore-certificate-errors')
    expect(script).toContain('--no-sandbox')
    expect(script.trimEnd().endsWith('"$@"')).toBe(true)
  })

  it('fails the pass when the sandbox cannot prepare it', async () => {
    const { backend } = recording(2)

    await expect(prepareBrowser(backend, 'https://staging.example')).rejects.toThrow(
      /could not be prepared \(exit 2\): staging\.example/,
    )
  })
})

describe('the screenshots a pass leaves', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
  const sandbox = (listed: string, files: Record<string, Buffer>) => {
    const commands: string[] = []
    const backend = {
      execute: async (command: string) => {
        commands.push(command)
        return { stdout: listed, stderr: '', exitCode: 0 }
      },
      downloadFile: async (path: string) => {
        const bytes = files[path]
        if (!bytes) throw new Error(`no such file ${path}`)
        return bytes
      },
    } as unknown as Parameters<typeof collectShots>[0]
    return { backend, commands }
  }

  it('reads each PNG of the directory by the file API, in the order of their names', async () => {
    const { backend, commands } = sandbox('02-b.png\n01-a.png\n', {
      [`${SHOTS_DIR}/01-a.png`]: PNG,
      [`${SHOTS_DIR}/02-b.png`]: PNG,
    })

    const shots = await collectShots(backend)

    expect(shots.map((s) => s.name)).toEqual(['01-a.png', '02-b.png'])
    expect(shots[0].png.equals(PNG)).toBe(true)
    expect(commands[0]).toContain(`ls -1 ${SHOTS_DIR}`)
  })

  it('reads nothing a name could reach outside the directory', async () => {
    const { backend } = sandbox('../secret.png\nnotes.txt\na b.png\n$(id).png\n', {})

    expect(await collectShots(backend)).toEqual([])
  })

  it('keeps at most twelve', async () => {
    const names = Array.from({ length: 20 }, (_, at) => `${String(at).padStart(2, '0')}.png`)
    const files = Object.fromEntries(names.map((name) => [`${SHOTS_DIR}/${name}`, PNG]))
    const { backend } = sandbox(names.join('\n'), files)

    expect(await collectShots(backend)).toHaveLength(12)
  })

  it('leaves out a file that cannot be read and keeps the rest', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { backend } = sandbox('01.png\n02.png\n', { [`${SHOTS_DIR}/02.png`]: PNG })

    expect((await collectShots(backend)).map((s) => s.name)).toEqual(['02.png'])
    expect(logged).toHaveBeenCalledOnce()
    logged.mockRestore()
  })

  it('reads none from a sandbox with no file API', async () => {
    const backend = {
      execute: async () => ({ stdout: '01.png', stderr: '', exitCode: 0 }),
    } as unknown as Parameters<typeof collectShots>[0]

    expect(await collectShots(backend)).toEqual([])
  })
})

describe('one agent pass', () => {
  it('runs in a browser sandbox of its own, in an empty directory, and stops it', async () => {
    const { deps, specs, commands, inputs, stops } = world()

    const run = await agentWith(deps, ACCESS)('Do the journey.', 'journey:release')

    expect(run).toEqual({ ok: true, answer: '{"passed":true,"observed":"fine"}', shots: [] })
    expect(specs).toHaveLength(1)
    expect(specs[0]).toMatchObject({
      image: 'browser',
      owner: { owner: 'release-check', roundId: 3, pass: 'journey:release' },
    })
    expect(specs[0].cacheKey).toBeUndefined()
    expect(commands).toHaveLength(1)
    expect(commands[0]).toContain(`mkdir -p ${WORK_DIR}`)
    expect(commands[0]).toContain(`chmod +x ${BROWSER}`)
    expect(inputs[0]).toMatchObject({ cwd: WORK_DIR, prompt: 'Do the journey.' })
    expect(stops()).toBe(1)
  })

  it('keeps the token and the cookie out of the prompt', async () => {
    const { deps, inputs } = world()

    await agentWith(deps, ACCESS)('Do the journey.', 'explorer')

    expect(JSON.stringify(inputs)).not.toMatch(/the-owner-token|sealed/)
  })

  it.each([
    ['the agent failed', { ok: false, summary: 'it crashed' }, 'it crashed'],
    [
      'the quota ran out',
      { ok: false, summary: '', quota: { message: 'resets at noon' } },
      'the quota ran out: resets at noon',
    ],
  ])(
    'says why there is no answer when %s, and stops the sandbox',
    async (_name, result, reason) => {
      const { deps, stops } = world(result as Partial<HarnessResult>)

      expect(await agentWith(deps, ACCESS)('p', 'explorer')).toEqual({
        ok: false,
        reason,
        ...('quota' in result ? { quota: { message: 'resets at noon' } } : { shots: [] }),
      })
      expect(stops()).toBe(1)
    },
  )

  it('says when a quota stop comes back, when the quota gave its reset (#1558)', async () => {
    const { deps } = world({
      ok: false,
      summary: '',
      quota: { message: "You've hit your weekly limit", resetsAt: 'Dec 28, 2099, 7pm (UTC)' },
    } as Partial<HarnessResult>)

    expect(await agentWith(deps, ACCESS)('p', 'journey:release')).toEqual({
      ok: false,
      reason: "the quota ran out: You've hit your weekly limit",
      quota: { message: "You've hit your weekly limit", resumesAt: '2099-12-28T19:00:00.000Z' },
    })
  })

  it('starts no sandbox when staging refuses the sign-in', async () => {
    const { deps, specs } = world({}, () => new Response('no', { status: 503 }))

    expect(await agentWith(deps, ACCESS)('p', 'explorer')).toEqual({
      ok: false,
      reason: 'the staging panel answered 503 to the sign-in',
    })
    expect(specs).toEqual([])
  })
})

it('cancels an owner sign-in when the gate expires', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(
    stagingCookie(
      ACCESS,
      async (_, options) => {
        options?.signal?.throwIfAborted()
        return signedIn()
      },
      controller.signal,
    ),
  ).rejects.toThrow()
})
