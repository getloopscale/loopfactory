import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import {
  BoundedOutput,
  cacheVolume,
  dockerSandboxProvider,
  egressRules,
  lineSplitter,
  orphanNetworks,
  orphanRules,
  proxyArgs,
  proxyUser,
  removeOrphanRules,
  removeStaleSandboxes,
  runDocker,
  sandboxArgs,
  localhostOnIpv4,
  sandboxEnv,
  staleNames,
  ORPHAN_RULES_MS,
  type Docker,
  type DockerProviderDeps,
  type DockerResult,
  type SpawnDocker,
} from './docker-sandbox'
import { streams, terminals } from './sandbox'

describe('egressRules', () => {
  it('lists each destination, with the headers the proxy attaches, and nothing else', () => {
    expect(
      egressRules({
        timeoutMs: 1,
        egress: [
          { domain: 'GitHub.com', headers: { authorization: 'Basic abc' } },
          { domain: 'registry.npmjs.org' },
          { domain: '*.pypi.org' },
        ],
      }),
    ).toEqual({
      allow: {
        'github.com': { headers: { authorization: 'Basic abc' } },
        'registry.npmjs.org': {},
        '*.pypi.org': {},
      },
    })
  })

  it('has no catch-all of its own: an empty spec allows nothing', () => {
    expect(egressRules({ timeoutMs: 1, egress: [] })).toEqual({ allow: {} })
  })
})

describe('sandboxEnv', () => {
  const env = sandboxEnv('http://proxy:8080')

  it('sends every tool through the proxy, in both spellings, but not the local machine', () => {
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
      expect(env[name]).toBe('http://proxy:8080')
    }
    expect(env.NO_PROXY).toContain('localhost')
  })

  it('makes every tool trust the same bundle, which holds the proxy certificate', () => {
    const bundle = env.SSL_CERT_FILE
    for (const name of [
      'CURL_CA_BUNDLE',
      'GIT_SSL_CAINFO',
      'REQUESTS_CA_BUNDLE',
      'NODE_EXTRA_CA_CERTS',
      'npm_config_cafile',
    ]) {
      expect(env[name], name).toBe(bundle)
    }
  })

  it('carries no credential of any kind', () => {
    expect(Object.keys(env).filter((k) => /token|key|secret|password/i.test(k))).toEqual([])
  })
})

const CERT = '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n'
const ok = (stdout = ''): DockerResult => ({ stdout, stderr: '', code: 0 })

/** A Docker that records every call and answers the way a healthy one does, unless told otherwise. */
function fakeDocker(over: (args: string[]) => DockerResult | undefined = () => undefined) {
  const calls: { args: string[]; input?: string }[] = []
  const docker: Docker = async (args, opts) => {
    calls.push({ args, input: opts?.input?.toString() })
    return over(args) ?? (args[0] === 'run' && args.includes('cat') ? ok(CERT) : ok())
  }
  const all = () => calls.map((c) => c.args.join(' '))
  return { docker, calls, all }
}

const spec = {
  timeoutMs: 600_000,
  egress: [
    { domain: 'github.com', headers: { authorization: 'Basic TOP-SECRET-VALUE' } },
    { domain: 'registry.npmjs.org' },
  ],
}
const instant = async () => {}
// The rules directories of these sandboxes go under a root of their own, so a sweep never touches the machine's.
const ROOT = mkdtempSync(join(tmpdir(), 'docker-sandbox-test-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))
const provider = (deps: DockerProviderDeps) => dockerSandboxProvider({ rulesRoot: ROOT, ...deps })

describe('creating a docker sandbox', () => {
  it('does not sweep a live sandbox with a longer limit than its own', async () => {
    const created = new Date(Date.now() - 100 * 60_000)
      .toISOString()
      .replace('T', ' ')
      .replace('Z', ' +0000 UTC')
    const { docker, all } = fakeDocker((args) => {
      const line = args.join(' ')
      if (line.includes('{{.Names}} {{.CreatedAt}}')) return ok(`factory-sbx-long ${created}\n`)
      return undefined
    })
    const sandbox = await provider({ docker, sleep: instant }).create({
      ...spec,
      timeoutMs: 30 * 60_000,
    })
    expect(all()).not.toContain('rm -f factory-sbx-long')
    await sandbox.stop()
  })

  it('makes a network with no way out, a proxy on it, and a sandbox with no capabilities', async () => {
    const { docker, all } = fakeDocker()
    const sandbox = await provider({ docker, sleep: instant }).create(spec)

    const commands = all()
    const index = (needle: string) => commands.findIndex((c) => c.includes(needle))
    expect(commands[index('network create')]).toContain('--internal')
    expect(index('network create')).toBeLessThan(index('--entrypoint mitmdump'))
    expect(index('--entrypoint mitmdump')).toBeLessThan(index('network connect --alias proxy'))
    expect(index('network connect')).toBeLessThan(index('-e HTTPS_PROXY'))
    const sandboxRun = commands.find((c) => c.includes('-e HTTPS_PROXY'))!
    expect(sandboxRun).toContain('--cap-drop ALL')
    expect(sandboxRun).toContain('--security-opt no-new-privileges')
    expect(sandboxRun).toContain('--pids-limit 4096')
    expect(sandboxRun).toContain('-e HTTPS_PROXY=http://proxy:8080')
    expect(sandboxRun).not.toContain('--privileged')
    await sandbox.stop()
  })

  it('never puts the value of a credential on a docker command: only the proxy reads it, from a host file', async () => {
    const { docker, calls } = fakeDocker()
    const sandbox = await provider({ docker, sleep: instant }).create(spec)

    const everything = JSON.stringify(calls)
    expect(everything).not.toContain('TOP-SECRET-VALUE')
    const proxy = calls.find((c) => c.args.includes('--entrypoint'))!.args
    const mount = proxy[proxy.indexOf(proxy.find((a) => a.endsWith(':/rules:ro'))!)]
    const rules = JSON.parse(readFileSync(`${mount.split(':')[0]}/rules.json`, 'utf8'))
    expect(rules.allow['github.com'].headers.authorization).toBe('Basic TOP-SECRET-VALUE')
    await sandbox.stop()
  })

  it('hands the proxy new credentials while the sandbox runs, by replacing its rules file whole', async () => {
    const { docker, calls } = fakeDocker()
    const sandbox = await provider({ docker, sleep: instant }).create(spec)
    const proxy = calls.find((c) => c.args.includes('--entrypoint'))!.args
    const rulesDir = proxy.find((a) => a.endsWith(':/rules:ro'))!.split(':')[0]

    await sandbox.updateEgress!([
      { domain: 'github.com', headers: { authorization: 'Basic RENEWED-VALUE' } },
      { domain: 'registry.npmjs.org' },
    ])

    const rules = JSON.parse(readFileSync(`${rulesDir}/rules.json`, 'utf8'))
    expect(rules.allow['github.com'].headers.authorization).toBe('Basic RENEWED-VALUE')
    // The proxy reads the file while it is replaced, so no half-written file may ever be there.
    expect(readdirSync(rulesDir)).toEqual(['rules.json'])
    expect(JSON.stringify(calls)).not.toContain('RENEWED-VALUE')
    await sandbox.stop()
  })

  it('keeps the rules where only the proxy, which runs as this process user, can read them', async () => {
    const { docker, calls } = fakeDocker()
    const sandbox = await provider({ docker, sleep: instant }).create(spec)
    const proxy = calls.find((c) => c.args.includes('--entrypoint'))!.args
    const rulesDir = proxy.find((a) => a.endsWith(':/rules:ro'))!.split(':')[0]
    const mode = (path: string) => statSync(path).mode & 0o777

    expect(rulesDir).toBe(
      join(ROOT, `factory-rules-${proxy[proxy.indexOf('--name') + 1].replace('factory-px-', '')}`),
    )
    expect(mode(rulesDir)).toBe(0o700)
    expect(mode(join(rulesDir, 'rules.json'))).toBe(0o600)
    expect(proxy[proxy.indexOf('--user') + 1]).toBe(proxyUser())
    // A file a crash left half written keeps no wider mode into the renewed rules.
    writeFileSync(join(rulesDir, '.rules.json.next'), 'stale', { mode: 0o644 })
    await sandbox.updateEgress!([{ domain: 'github.com', headers: { authorization: 'Basic R' } }])
    expect(mode(join(rulesDir, 'rules.json'))).toBe(0o600)
    expect(readdirSync(rulesDir)).toEqual(['rules.json'])
    await sandbox.stop()
  })

  it('removes, before it makes its own, the rules a sandbox that did not stop cleanly left behind', async () => {
    const root = mkdtempSync(join(tmpdir(), 'docker-sandbox-orphans-'))
    try {
      const left = join(root, 'factory-rules-0123456789')
      mkdirSync(left)
      const old = new Date(Date.now() - 2 * ORPHAN_RULES_MS)
      utimesSync(left, old, old)
      const { docker } = fakeDocker()
      const sandbox = await dockerSandboxProvider({
        docker,
        sleep: instant,
        rulesRoot: root,
      }).create(spec)

      const remaining = readdirSync(root)
      expect(remaining).not.toContain('factory-rules-0123456789')
      expect(remaining).toHaveLength(1)
      await sandbox.stop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses new egress rules that would leave the sandbox without a policy', async () => {
    const { docker } = fakeDocker()
    const sandbox = await provider({ docker, sleep: instant }).create(spec)

    await expect(sandbox.updateEgress!([])).rejects.toThrow(/refusing to run without isolation/)
    await sandbox.stop()
  })

  it('trusts the proxy certificate for every tool before it lets the run start', async () => {
    const { docker, calls, all } = fakeDocker()
    const sandbox = await provider({ docker, sleep: instant }).create(spec)

    const upload = calls.find(
      (c) => c.args.join(' ').includes('cat > "$1"') && c.args.at(-1) === '/tmp/factory-ca.pem',
    )
    expect(upload?.input).toBe(CERT)
    expect(
      all().some((c) => c.includes('cat /etc/ssl/certs/ca-certificates.crt /tmp/factory-ca.pem >')),
    ).toBe(true)
    await sandbox.stop()
  })

  it('names localhost on 127.0.0.1 alone before the run starts, as a hosted runner does', async () => {
    const hosts = '127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n'
    const { docker, calls } = fakeDocker((args) =>
      args.at(-1) === '/etc/hosts' && args.includes('cat') ? ok(hosts) : undefined,
    )
    const sandbox = await provider({ docker, sleep: instant }).create(spec)

    const write = calls.find((c) => c.args.join(' ').includes('cat > /etc/hosts'))
    expect(write?.args.slice(0, 4)).toEqual(['exec', '-i', '-u', 'root'])
    expect(write?.input).toBe('127.0.0.1\tlocalhost\n::1\tip6-localhost ip6-loopback\n')
    await sandbox.stop()
  })

  it('removes the sandbox, the proxy, the network and the rules once it is stopped', async () => {
    const { docker, all, calls } = fakeDocker()
    const sandbox = await provider({ docker, sleep: instant }).create(spec)
    const rulesDir = calls
      .find((c) => c.args.includes('--entrypoint'))!
      .args.find((a) => a.endsWith(':/rules:ro'))!
      .split(':')[0]

    await sandbox.stop()

    const commands = all()
    expect(commands.some((c) => /^rm -f factory-sbx-\w+ factory-px-\w+$/.test(c))).toBe(true)
    expect(commands.some((c) => /^network rm factory-sbx-\w+$/.test(c))).toBe(true)
    expect(() => readFileSync(`${rulesDir}/rules.json`)).toThrow()
  })

  it('cleans up what it made when a step fails, and says which', async () => {
    const { docker, all } = fakeDocker((args) =>
      args[0] === 'run' && args.includes('HTTPS_PROXY=http://proxy:8080')
        ? { stdout: '', stderr: 'no space left on device', code: 125 }
        : undefined,
    )

    await expect(provider({ docker, sleep: instant }).create(spec)).rejects.toThrow(
      /docker run -d failed: no space left/,
    )
    expect(all().some((c) => c.startsWith('rm -f '))).toBe(true)
    expect(all().some((c) => c.startsWith('network rm '))).toBe(true)
  })

  it('gives up, and cleans up, when the proxy never answers', async () => {
    let waits = 0
    const { docker, all } = fakeDocker((args) =>
      args.join(' ').includes('/dev/tcp/proxy/8080')
        ? { stdout: '', stderr: '', code: 1 }
        : undefined,
    )
    const sleep = async () => {
      waits += 1
    }

    await expect(provider({ docker, sleep }).create(spec)).rejects.toThrow(
      'the egress proxy did not start',
    )
    expect(waits).toBe(31)
    expect(all().some((c) => c.startsWith('rm -f '))).toBe(true)
  })

  it('waits for the proxy, and goes on once it answers', async () => {
    let probes = 0
    const { docker } = fakeDocker((args) => {
      if (!args.join(' ').includes('/dev/tcp/proxy/8080')) return undefined
      probes += 1
      return { stdout: '', stderr: '', code: probes < 3 ? 1 : 0 }
    })
    const sandbox = await provider({ docker, sleep: instant }).create(spec)
    expect(probes).toBe(3)
    await sandbox.stop()
  })

  it('builds the image only when it is missing, and makes the CA only when there is none, once for all', async () => {
    let made = false
    const { docker, all } = fakeDocker((args) => {
      const line = args.join(' ')
      if (line.startsWith('image inspect')) return { stdout: '', stderr: '', code: 1 }
      if (line.includes('mitmdump --listen-port 18080')) {
        made = true
        return ok()
      }
      if (args[0] === 'run' && args.includes('cat')) return ok(made ? CERT : '')
      return undefined
    })
    const sandboxes = provider({ docker, sleep: instant })

    await (await sandboxes.create(spec)).stop()
    await (await sandboxes.create(spec)).stop()

    expect(all().filter((c) => c.startsWith('build ')).length).toBe(1)
    expect(all().filter((c) => c.includes('mitmdump --listen-port 18080')).length).toBe(1)
  })

  it('builds the go image on the default one from Dockerfile.go, once, and starts a go sandbox from it', async () => {
    const { docker, all } = fakeDocker((args) =>
      args.join(' ').startsWith('image inspect') ? { stdout: '', stderr: '', code: 1 } : undefined,
    )
    const sandboxes = provider({ docker, sleep: instant })

    await (await sandboxes.create({ ...spec, image: 'go' })).stop()
    await (await sandboxes.create({ ...spec, image: 'go' })).stop()

    const builds = all().filter((c) => c.startsWith('build '))
    expect(builds).toHaveLength(2)
    expect(builds[0]).toMatch(/^build -t loopfactory-sandbox:5 /)
    expect(builds[1]).toMatch(
      /^build -t loopfactory-sandbox-go:7 --build-arg BASE=loopfactory-sandbox:5 -f \S*ops\/sandbox\/Dockerfile\.go /,
    )
    const sandboxRun = all().find((c) => c.includes('-e HTTPS_PROXY'))!
    expect(sandboxRun).toContain('loopfactory-sandbox-go:7')
    expect(sandboxRun).not.toContain('loopfactory-sandbox-browser')
  })

  it('says so when the proxy can make no certificate', async () => {
    const { docker } = fakeDocker((args) =>
      args[0] === 'run' && args.includes('cat') ? ok('') : undefined,
    )
    await expect(provider({ docker, sleep: instant }).create(spec)).rejects.toThrow(
      'no CA certificate',
    )
  })

  it('sizes the sandbox from the environment', () => {
    expect(
      sandboxArgs('n', 'net', { FACTORY_SANDBOX_MEMORY: '8g', FACTORY_SANDBOX_CPUS: '2' }).join(
        ' ',
      ),
    ).toMatch(/--memory 8g --memory-swap 8g --cpus 2/)
    expect(sandboxArgs('n', 'net', {}).join(' ')).toMatch(/--memory 5g --memory-swap 5g --cpus 3/)
  })

  it('runs an init as the first process of the sandbox, so an orphan that exits is reaped, not left a zombie', () => {
    // Without it a grandchild whose parent exited stays a zombie under the container's first process, and
    // `kill(pid, 0)` still finds it: a test that checks a subprocess is gone fails for the sandbox's sake.
    const args = sandboxArgs('n', 'net', {})
    expect(args).toContain('--init')
    expect(args.indexOf('--init')).toBeLessThan(args.indexOf('loopfactory-sandbox:5'))
  })

  it('gives the proxy no capabilities and a memory limit, and the sandbox no volume at all', () => {
    const proxy = proxyArgs('px', '/rules-dir').join(' ')
    expect(proxy).toContain('--cap-drop ALL')
    expect(proxy).toContain('--memory 512m')
    expect(proxy).toContain('/rules-dir:/rules:ro')
    expect(sandboxArgs('n', 'net', {})).not.toContain('-v')
  })

  it('runs the proxy as the given user, with no way to reach the host', () => {
    const proxy = proxyArgs('px', '/rules-dir', '1000:1001')
    expect(proxy.join(' ')).toContain('--user 1000:1001')
    expect(proxy).not.toContain('--add-host')
    expect(proxy.join(' ')).not.toContain('host.docker.internal')
    expect(proxyUser({ uid: () => 1000, gid: () => 1001 })).toBe('1000:1001')
    expect(proxyUser({})).toBe('mitmproxy')
  })

  it('keeps a repository downloads in a volume of its own, shared only by its sandboxes', () => {
    const args = sandboxArgs('n', 'net', {}, 'getloopscale/Loopzero-SDK')
    const volume = cacheVolume('getloopscale/Loopzero-SDK')
    expect(args.join(' ')).toContain(`-v ${volume}:/cache`)
    expect(volume).toMatch(/^loopfactory-cache-getloopscale-loopzero-sdk-[0-9a-f]{12}$/)
    expect(cacheVolume('getloopscale/Loopzero-SDK')).toBe(volume)
    expect(cacheVolume('a/b')).not.toBe(cacheVolume('a/c'))
    expect(cacheVolume('org/a-b')).not.toBe(cacheVolume('org-a/b'))
    expect(cacheVolume('weird name!!')).toMatch(/^loopfactory-cache-weird-name--[0-9a-f]{12}$/)
    expect(cacheVolume('weird name!!')).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/)
  })
})

describe('using a docker sandbox', () => {
  const run = async (reply: DockerResult) => {
    const { docker, calls } = fakeDocker((args) => (args.includes('timeout') ? reply : undefined))
    const sandbox = await provider({ docker, sleep: instant }).create(spec)
    return { sandbox, calls }
  }

  it('runs a command as the sandbox user in /work, through a timeout inside the container', async () => {
    const { sandbox, calls } = await run({ stdout: 'out', stderr: 'err', code: 3 })
    const result = await sandbox.backend.execute('make test', { timeoutMs: 90_000 })

    expect(result).toEqual({ stdout: 'out', stderr: 'err', exitCode: 3, timedOut: false })
    const exec = calls.find((c) => c.args.includes('timeout'))!.args
    expect(exec.slice(0, 5)).toEqual(['exec', '-u', 'node', '-w', '/work'])
    expect(exec.slice(-7)).toEqual(['timeout', '-k', '5', '90', 'sh', '-c', 'make test'])
    await sandbox.stop()
  })

  it('gives a command with no timeout of its own ten minutes, the time a clone through the proxy can take', async () => {
    const { sandbox, calls } = await run({ stdout: '', stderr: '', code: 0 })
    await sandbox.backend.execute('git clone --quiet -- https://github.com/o/r.git work')

    const exec = calls.find((c) => c.args.includes('timeout'))!.args
    expect(exec[exec.indexOf('timeout') + 3]).toBe('600')
    await sandbox.stop()
  })

  it('reports a command that hit its timeout, or was killed for it, as timed out', async () => {
    for (const code of [124, 137]) {
      const { sandbox } = await run({ stdout: '', stderr: '', code })
      expect(await sandbox.backend.execute('sleep 99', { timeoutMs: 2_000 })).toMatchObject({
        exitCode: 124,
        timedOut: true,
        stderr: expect.stringContaining('timed out after 2000 ms'),
      })
      await sandbox.stop()
    }
  })

  it('says a command killed for the sandbox memory limit ran out of memory, and is not a timeout', async () => {
    const { docker } = fakeDocker((args) =>
      args.includes('timeout')
        ? { stdout: 'partial', stderr: 'Killed', code: 137 }
        : args[0] === 'inspect'
          ? ok('true\n')
          : undefined,
    )
    const sandbox = await provider({ docker, sleep: instant }).create(spec)
    const result = await sandbox.backend.execute('pnpm build', { timeoutMs: 60_000 })
    expect(result).toMatchObject({ exitCode: 137, timedOut: false, stdout: 'partial' })
    expect(result.stderr).toContain('out of memory')
    expect(result.stderr).toContain('Killed')
    expect(result.stderr).not.toContain('timed out')
    await sandbox.stop()
  })

  it('still calls a 137 a timeout when the sandbox was not out of memory', async () => {
    const { docker } = fakeDocker((args) =>
      args.includes('timeout')
        ? { stdout: '', stderr: '', code: 137 }
        : args[0] === 'inspect'
          ? ok('false\n')
          : undefined,
    )
    const sandbox = await provider({ docker, sleep: instant }).create(spec)
    expect(await sandbox.backend.execute('sleep 99', { timeoutMs: 2_000 })).toMatchObject({
      exitCode: 124,
      timedOut: true,
    })
    await sandbox.stop()
  })

  it('does not ask docker about memory unless the command was killed', async () => {
    const { sandbox, calls } = await run({ stdout: '', stderr: '', code: 1 })
    await sandbox.backend.execute('false')
    expect(calls.some((c) => c.args[0] === 'inspect')).toBe(false)
    await sandbox.stop()
  })

  it('rounds the timeout up to a whole second, and never below one', async () => {
    const { sandbox, calls } = await run({ stdout: '', stderr: '', code: 0 })
    await sandbox.backend.execute('a', { timeoutMs: 1_200 })
    await sandbox.backend.execute('b', { timeoutMs: 1 })
    const seconds = calls
      .filter((c) => c.args.includes('timeout'))
      .map((c) => c.args[c.args.indexOf('timeout') + 3])
    expect(seconds).toEqual(['2', '1'])
    await sandbox.stop()
  })

  it('cuts what a command prints to what memory can hold', async () => {
    const { sandbox } = await run({ stdout: 'x'.repeat(30 * 1024 * 1024), stderr: '', code: 0 })
    expect((await sandbox.backend.execute('yes')).stdout.length).toBe(20 * 1024 * 1024)
    await sandbox.stop()
  })

  it('writes a file by stdin, with the path as an argument and never inside the shell string', async () => {
    const { sandbox, calls } = await run({ stdout: '', stderr: '', code: 0 })
    await sandbox.backend.uploadFile('/tmp/it $(touch pwned).txt', Buffer.from('data'))
    const upload = calls.find((c) => c.args.at(-1) === '/tmp/it $(touch pwned).txt')!
    expect(upload.input).toBe('data')
    expect(upload.args).toContain('-i')
    expect(upload.args.at(-3)).toBe('mkdir -p "$(dirname "$1")" && cat > "$1"')
    await sandbox.stop()
  })
})

describe('cleaning up what a crash left', () => {
  const now = Date.parse('2026-11-05T20:00:00-03:00')
  const listing =
    'factory-sbx-aaa 2026-11-05 14:00:00 -0300 -03\nfactory-px-aaa 2026-11-05 14:00:00 -0300 -03\nfactory-sbx-bbb 2026-11-05 19:50:00 -0300 -03\n'

  it('names the sandboxes older than the age, and none younger or with a date it cannot read', () => {
    expect(staleNames(listing, 60 * 60_000, now)).toEqual(['factory-sbx-aaa', 'factory-px-aaa'])
    expect(staleNames(listing, 24 * 3_600_000, now)).toEqual([])
    expect(staleNames('factory-sbx-x not a date\n', 1, now)).toEqual([])
    expect(staleNames('', 1, now)).toEqual([])
  })

  it('names the networks whose sandbox and proxy are both gone', () => {
    expect(
      orphanNetworks(['factory-sbx-aaa', 'factory-sbx-bbb'], ['factory-sbx-bbb', 'factory-px-bbb']),
    ).toEqual(['factory-sbx-aaa'])
    expect(orphanNetworks(['factory-sbx-aaa'], ['factory-px-aaa'])).toEqual([])
    expect(orphanNetworks([], [])).toEqual([])
  })

  it('removes the stale containers and then the networks nobody uses, and counts the containers', async () => {
    const { docker, all } = fakeDocker((args) => {
      const line = args.join(' ')
      if (line.includes('{{.Names}} {{.CreatedAt}}')) return ok(listing)
      if (line.includes('ps -a') && line.includes('{{.Names}}')) return ok('factory-sbx-bbb\n')
      if (line.startsWith('network ls'))
        return ok(
          'factory-sbx-aaa 2026-11-05 14:00:00.1 -0300 -03\nfactory-sbx-bbb 2026-11-05 14:00:00.1 -0300 -03\n',
        )
      return undefined
    })

    const removed = await removeStaleSandboxes(60 * 60_000, docker, now)

    expect(removed).toBe(2)
    expect(all()).toContain('rm -f factory-sbx-aaa')
    expect(all()).toContain('rm -f factory-px-aaa')
    expect(all()).toContain('network rm factory-sbx-aaa')
    expect(all()).not.toContain('network rm factory-sbx-bbb')
  })

  it('keeps a network made a moment ago whose sandbox does not exist yet, as one another run is starting', async () => {
    // A run creates its network first and its containers after; a sweep in between saw it as an orphan
    // and removed it, and the run failed with "network factory-sbx-… not found" (task 613, 2026-11-10).
    const { docker, all } = fakeDocker((args) => {
      const line = args.join(' ')
      if (line.includes('{{.Names}} {{.CreatedAt}}')) return ok('')
      if (line.includes('ps -a') && line.includes('{{.Names}}')) return ok('')
      if (line.startsWith('network ls'))
        return ok('factory-sbx-ccc 2026-11-05 19:59:58.5 -0300 -03\n')
      return undefined
    })

    await removeStaleSandboxes(60 * 60_000, docker, now)

    expect(all().filter((call) => call.startsWith('network rm'))).toEqual([])
  })
})

describe('cleaning up the rules a crash left', () => {
  const now = Date.parse('2026-11-29T12:00:00Z')
  const old = now - ORPHAN_RULES_MS
  const young = now - ORPHAN_RULES_MS + 1

  it('names the old rules no container owns, and keeps those of a live sandbox or of one that is starting', () => {
    const dirs = [
      { name: 'factory-rules-aaa', modifiedMs: old },
      { name: 'factory-rules-bbb', modifiedMs: old },
      { name: 'factory-rules-ccc', modifiedMs: young },
      { name: 'factory-rules-x7Yz2q', modifiedMs: old },
      { name: 'something-else', modifiedMs: old },
    ]
    expect(
      orphanRules(dirs, ['factory-px-aaa', 'factory-sbx-aaa'], [], ORPHAN_RULES_MS, now),
    ).toEqual(['factory-rules-bbb', 'factory-rules-x7Yz2q'])
    expect(orphanRules(dirs.slice(1, 2), ['factory-sbx-bbb'], [], ORPHAN_RULES_MS, now)).toEqual([])
    expect(orphanRules([], [], [], ORPHAN_RULES_MS, now)).toEqual([])
    // A directory named before it carried its sandbox id is kept while a container still mounts it.
    expect(
      orphanRules(dirs, [], ['factory-rules-x7Yz2q', 'factory-rules-bbb'], ORPHAN_RULES_MS, now),
    ).toEqual(['factory-rules-aaa'])
  })

  it('removes them from the disk, and only them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'docker-sandbox-orphans-'))
    try {
      const make = (name: string, at: number) => {
        mkdirSync(join(root, name))
        writeFileSync(join(root, name, 'rules.json'), '{}')
        utimesSync(join(root, name), at / 1000, at / 1000)
      }
      make('factory-rules-aaa', old)
      make('factory-rules-bbb', old)
      make('factory-rules-ccc', young)
      make('other', old)
      make('factory-rules-x7Yz2q', old)
      writeFileSync(join(root, 'factory-rules-file'), '')
      utimesSync(join(root, 'factory-rules-file'), old / 1000, old / 1000)
      const { docker, all } = fakeDocker((args) => {
        if (args[0] === 'ps') return ok('factory-px-aaa\nfactory-px-legacy\n')
        if (args[0] === 'inspect') return ok(`${join(root, 'factory-rules-x7Yz2q')}\n\n`)
        return undefined
      })

      expect(await removeOrphanRules(root, docker, now)).toEqual(['factory-rules-bbb'])
      expect(all().find((c) => c.startsWith('inspect'))).toMatch(
        /factory-px-aaa factory-px-legacy$/,
      )
      expect(readdirSync(root).sort()).toEqual([
        'factory-rules-aaa',
        'factory-rules-ccc',
        'factory-rules-file',
        'factory-rules-x7Yz2q',
        'other',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('removes nothing when Docker cannot say which sandboxes exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'docker-sandbox-orphans-'))
    try {
      mkdirSync(join(root, 'factory-rules-bbb'))
      utimesSync(join(root, 'factory-rules-bbb'), old / 1000, old / 1000)
      const { docker } = fakeDocker(() => ({ stdout: '', stderr: 'daemon down', code: 1 }))

      await expect(removeOrphanRules(root, docker, now)).rejects.toThrow(/daemon down/)
      expect(readdirSync(root)).toEqual(['factory-rules-bbb'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('removes nothing when Docker cannot say what the sandboxes mount', async () => {
    const root = mkdtempSync(join(tmpdir(), 'docker-sandbox-orphans-'))
    try {
      mkdirSync(join(root, 'factory-rules-x7Yz2q'))
      utimesSync(join(root, 'factory-rules-x7Yz2q'), old / 1000, old / 1000)
      const { docker } = fakeDocker((args) => {
        if (args[0] === 'ps') return ok('factory-px-legacy\n')
        if (args[0] === 'inspect') return { stdout: '', stderr: 'No such object', code: 1 }
        return undefined
      })

      await expect(removeOrphanRules(root, docker, now)).rejects.toThrow(/No such object/)
      expect(readdirSync(root)).toEqual(['factory-rules-x7Yz2q'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the test suites and the real Docker', () => {
  it('never reach it: the docker on the PATH of a test, or of a mutant of this module, refuses to run', () => {
    // What the provider spawns when no `docker` is given. Asking it directly, rather than through `create`,
    // keeps the answer from depending on which of its parallel steps fails first.
    const run = spawnSync('docker', ['ps'], { encoding: 'utf8' })
    expect(run.status).toBe(97)
    expect(run.stderr).toMatch(/never run the real docker/)
  })
})

describe('reading a command while it runs', () => {
  it('hands each line over once it is whole, however the output was cut, and the last one at the end', () => {
    const seen: string[] = []
    const split = lineSplitter((line) => seen.push(line))
    split.push('{"a":')
    split.push('1}\n{"b"')
    split.push(':2}\r\n\n{"c":3}')
    expect(seen).toEqual(['{"a":1}', '{"b":2}'])
    split.end()
    expect(seen).toEqual(['{"a":1}', '{"b":2}', '{"c":3}'])
  })

  it('streams the output of a command through the same timeout, and still returns all of it', async () => {
    const calls: string[][] = []
    const docker: Docker = async (args, opts) => {
      calls.push(args)
      if (!args.includes('timeout'))
        return args[0] === 'run' && args.includes('cat') ? ok(CERT) : ok()
      opts?.onStdout?.('one\ntw')
      opts?.onStdout?.('o\n')
      return { stdout: 'one\ntwo\n', stderr: 'warn', code: 0 }
    }
    const sandbox = await provider({ docker, sleep: instant }).create(spec)
    const lines: string[] = []
    if (!streams(sandbox.backend)) throw new Error('the docker backend must stream')
    const result = await sandbox.backend.executeStreaming('claude -p', {
      timeoutMs: 5_000,
      onStdoutLine: (line) => lines.push(line),
    })

    expect(lines).toEqual(['one', 'two'])
    expect(result).toEqual({ stdout: 'one\ntwo\n', stderr: 'warn', exitCode: 0, timedOut: false })
    expect(calls.find((c) => c.includes('timeout'))!.slice(-7)).toEqual([
      'timeout',
      '-k',
      '5',
      '5',
      'sh',
      '-c',
      'claude -p',
    ])
    await sandbox.stop()
  })
})

describe('a docker sandbox that reaches its time limit', () => {
  it('says that it reached its limit when a command runs after it was stopped', async () => {
    vi.useFakeTimers()
    try {
      const { docker } = fakeDocker((args) =>
        args[0] === 'exec' && args.includes('timeout')
          ? { stdout: '', stderr: 'Error response from daemon: No such container: x', code: 1 }
          : undefined,
      )
      const sandbox = await provider({ docker, sleep: instant }).create({
        ...spec,
        timeoutMs: 1_800_000,
      })
      await vi.advanceTimersByTimeAsync(1_800_000)

      const result = await sandbox.backend.execute('npm test')

      expect(result).toEqual({
        stdout: '',
        stderr:
          'the sandbox reached its 30-minute limit and was stopped; the run took longer than a run may last',
        exitCode: 1,
        timedOut: false,
      })
      await sandbox.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says that it reached its limit when a file is written after it was stopped', async () => {
    vi.useFakeTimers()
    try {
      const { docker } = fakeDocker((args) =>
        args[0] === 'exec' && args.includes('/tmp/msg')
          ? { stdout: '', stderr: 'Error response from daemon: No such container: x', code: 1 }
          : undefined,
      )
      const sandbox = await provider({ docker, sleep: instant }).create({
        ...spec,
        timeoutMs: 3_000_000,
      })
      await vi.advanceTimersByTimeAsync(3_000_000)

      const error = await sandbox.backend.uploadFile('/tmp/msg', 'x').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe(
        'the sandbox reached its 50-minute limit and was stopped; the run took longer than a run may last',
      )
      expect(String((error as Error).cause)).toContain('No such container')
      await sandbox.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the error of a file write that fails before the limit', async () => {
    const { docker } = fakeDocker((args) =>
      args[0] === 'exec' && args.includes('/tmp/msg')
        ? { stdout: '', stderr: 'no space left on device', code: 1 }
        : undefined,
    )
    const sandbox = await provider({ docker, sleep: instant }).create(spec)

    await expect(sandbox.backend.uploadFile('/tmp/msg', 'x')).rejects.toThrow(
      /docker exec -i failed: no space left on device/,
    )
    await sandbox.stop()
  })

  it('keeps what a command that still succeeds after the limit printed', async () => {
    vi.useFakeTimers()
    try {
      const { docker } = fakeDocker((args) =>
        args[0] === 'exec' && args.includes('timeout')
          ? { stdout: 'ok\n', stderr: '', code: 0 }
          : undefined,
      )
      const sandbox = await provider({ docker, sleep: instant }).create(spec)
      await vi.advanceTimersByTimeAsync(spec.timeoutMs)

      expect(await sandbox.backend.execute('true')).toMatchObject({ stdout: 'ok\n', exitCode: 0 })
      await sandbox.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the error of a command that fails before the limit', async () => {
    const { docker } = fakeDocker((args) =>
      args[0] === 'exec' && args.includes('timeout')
        ? { stdout: '', stderr: 'npm ERR! missing script', code: 1 }
        : undefined,
    )
    const sandbox = await provider({ docker, sleep: instant }).create(spec)

    const result = await sandbox.backend.execute('npm test')

    expect(result.stderr).toBe('npm ERR! missing script')
    await sandbox.stop()
  })
})

describe('localhostOnIpv4', () => {
  // Docker names localhost on ::1 too, and a server told to listen on localhost binds ::1 first while a
  // client's lookup drops ::1 in a container with no other IPv6 address: the two never meet.
  it('takes localhost off the ::1 line and keeps its other names', () => {
    expect(
      localhostOnIpv4('127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n'),
    ).toBe('127.0.0.1\tlocalhost\n::1\tip6-localhost ip6-loopback\n')
  })

  it('drops a ::1 line that named only localhost, and leaves every other line as it was', () => {
    const hosts = '127.0.0.1 localhost\n::1 localhost\nff02::1\tip6-allnodes\n172.20.0.3\tabc\n'
    expect(localhostOnIpv4(hosts)).toBe(
      '127.0.0.1 localhost\nff02::1\tip6-allnodes\n172.20.0.3\tabc\n',
    )
  })

  it('adds localhost on 127.0.0.1 when no line names it there', () => {
    expect(localhostOnIpv4('::1\tlocalhost\n')).toBe('127.0.0.1\tlocalhost\n')
  })

  it('changes nothing in a file that already names localhost on 127.0.0.1 alone', () => {
    const hosts = '127.0.0.1\tlocalhost\n::1\tip6-localhost ip6-loopback\n'
    expect(localhostOnIpv4(hosts)).toBe(hosts)
  })
})

describe('a docker terminal', () => {
  /** A `docker exec` that is a pair of pipes the test drives. */
  function fakeProcess() {
    const stdout = new EventEmitter()
    const stderr = new EventEmitter()
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>
    const written: string[] = []
    child.stdout = stdout
    child.stderr = stderr
    child.stdin = { write: (d: string) => written.push(d), end: () => {} }
    child.kill = () => {
      child.emit('close', 137)
    }
    return { child, stdout, written }
  }

  it('runs the command under script with the size, relays bytes, resizes through the pid file and kills', async () => {
    const { docker, all } = fakeDocker()
    const proc = fakeProcess()
    let args: string[] = []
    const sandbox = await provider({
      docker,
      sleep: instant,
      spawn: (a) => {
        args = a
        return proc.child as never
      },
    }).create(spec)
    const backend = sandbox.backend
    if (!terminals(backend)) throw new Error('no terminal')

    const term = await backend.openTerminal("claude --resume x'y", {
      cols: 90,
      rows: 30,
      cwd: '/work/r',
    })
    expect(args.slice(0, 8)).toEqual([
      'exec',
      '-i',
      '-u',
      'node',
      '-w',
      '/work/r',
      '-e',
      'TERM=xterm-256color',
    ])
    const joined = args.join(' ')
    expect(joined).toContain('script -qfc')
    expect(joined).toContain('stty cols 90 rows 30')
    // The command is one quoted word: the quote in it cannot end it.
    expect(joined).toContain(`'claude --resume x'\\''y'`)

    const seen: string[] = []
    term.onData((d) => seen.push(Buffer.from(d).toString()))
    proc.stdout.emit('data', Buffer.from('hello'))
    expect(seen).toEqual(['hello'])
    term.write('ls\n')
    expect(proc.written).toEqual(['ls\n'])

    await term.resize(120, 40)
    expect(all().at(-1)).toContain('stty cols 120 rows 40')
    await expect(term.resize(0, 40)).rejects.toThrow(/bad terminal size/)

    await term.kill()
    expect(await term.wait()).toEqual({ exitCode: 137 })
    await sandbox.stop()
  })
})

describe('the docker runner', () => {
  const MB = 1024 * 1024
  const MAX = 20 * MB

  /** A `docker` child whose output the test writes, and that closes with `code`. */
  function child() {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: { end: vi.fn() },
    })
    return proc
  }

  it('holds no more than its bound however much arrives, and keeps the start and the end', () => {
    const held = new BoundedOutput(MAX)
    let most = 0
    held.push(Buffer.from('START'))
    const chunk = Buffer.alloc(MB, 'x')
    for (let i = 0; i < 60; i++) {
      held.push(chunk)
      most = Math.max(most, held.held())
    }
    held.push(Buffer.from('END'))
    most = Math.max(most, held.held())
    expect(most).toBeLessThanOrEqual(MAX)
    const text = held.toString()
    expect(text.startsWith('START')).toBe(true)
    expect(text.endsWith('xEND')).toBe(true)
    expect(text).toContain('bytes dropped]')
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX)
  })

  it('says exactly how many bytes it dropped', () => {
    const held = new BoundedOutput(200)
    held.push(Buffer.alloc(100, 'a'))
    held.push(Buffer.alloc(100, 'b'))
    held.push(Buffer.alloc(100, 'c'))
    // 100 head bytes, 36 tail bytes (200 - 100 - 64): 164 of the 300 went.
    expect(held.held()).toBe(136)
    expect(held.toString()).toBe(`${'a'.repeat(100)}\n[164 bytes dropped]\n${'c'.repeat(36)}`)
  })

  it('keeps output under the bound whole', () => {
    const held = new BoundedOutput(MAX)
    held.push(Buffer.from('one\n'))
    held.push(Buffer.from('two\n'))
    expect(held.toString()).toBe('one\ntwo\n')
  })

  it('streams every piece, bounds stdout and stderr, and reports the exit code', async () => {
    const proc = child()
    const start = vi.fn(() => proc) as unknown as SpawnDocker
    const pieces: string[] = []
    const result = runDocker(['exec', 'c'], { onStdout: (p) => pieces.push(p) }, start)
    proc.stdout.emit('data', Buffer.from('head'))
    for (let i = 0; i < 25; i++) {
      proc.stdout.emit('data', Buffer.alloc(MB, 'o'))
      proc.stderr.emit('data', Buffer.alloc(MB, 'e'))
    }
    proc.stdout.emit('data', Buffer.from('tail'))
    proc.emit('close', 3)
    const { stdout, stderr, code } = await result
    expect(code).toBe(3)
    expect(pieces).toHaveLength(27)
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(MAX)
    expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(MAX)
    expect(stdout.startsWith('head')).toBe(true)
    expect(stdout.endsWith('otail')).toBe(true)
    expect(stderr).toContain('bytes dropped]')
  })

  it('reports a child closed by a signal as a failure, with what it printed', async () => {
    const proc = child()
    const result = runDocker(['exec', 'c'], {}, (() => proc) as unknown as SpawnDocker)
    proc.stdout.emit('data', Buffer.from('partial'))
    proc.emit('close', null)
    expect(await result).toEqual({ stdout: 'partial', stderr: '', code: 1 })
  })
})
