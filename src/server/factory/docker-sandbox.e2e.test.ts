import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { dockerSandboxProvider, removeStaleSandboxes } from './docker-sandbox'
import { prepareDeclaredPackageManager } from './package-manager'
import { SANDBOX_TOOLCHAIN } from './sandbox-toolchain'
import { createIsolatedSandbox, imageEgress, terminals, type IsolatedSandbox } from './sandbox'

// Runs real containers: Docker must be up. It needs the internet for the allowed domains it reaches.
// The rule of an HTTPS echo service carries a header: the proxy attaches it over HTTPS only, from rules only the
// proxy may read, and it never exists inside the sandbox. The value is no credential.
const ECHO = 'postman-echo.com'
const ORIGINAL_EGRESS = [
  { domain: 'registry.npmjs.org' },
  { domain: 'github.com' },
  { domain: ECHO, headers: { authorization: 'Bearer the-real-secret' } },
]
const NO_REGISTRY = [{ domain: 'github.com' }]
let sandbox: IsolatedSandbox
const sh = (command: string, timeoutMs = 60_000) => sandbox.backend.execute(command, { timeoutMs })

beforeAll(async () => {
  sandbox = await createIsolatedSandbox(dockerSandboxProvider(), {
    timeoutMs: 10 * 60_000,
    egress: ORIGINAL_EGRESS,
  })
}, 300_000)

afterAll(async () => {
  await sandbox?.stop()
})

describe('a terminal in the docker sandbox', () => {
  it('sends echo through the pseudo-terminal and reads it back, and follows a resize', async () => {
    const backend = sandbox.backend
    if (!terminals(backend)) throw new Error('the docker sandbox opens no terminal')
    const term = await backend.openTerminal('sh', { cols: 80, rows: 24 })
    let seen = ''
    term.onData((d) => {
      seen += d
    })
    const until = async (text: string) => {
      for (let i = 0; i < 100 && !seen.includes(text); i += 1) {
        await new Promise((done) => setTimeout(done, 100))
      }
      expect(seen).toContain(text)
    }
    term.write('echo from-$((40 + 2))\n')
    await until('from-42')
    await term.resize(120, 40)
    term.write('stty size\n')
    await until('40 120')
    term.write('exit\n')
    expect((await term.wait()).exitCode).toBe(0)
  }, 60_000)
})

describe('the docker sandbox', () => {
  it('runs a command as an ordinary user in /work and reports the real exit code', async () => {
    expect(await sh('id -un; pwd')).toMatchObject({ stdout: 'node\n/work\n', exitCode: 0 })
    expect(await sh('echo oops >&2; exit 7')).toMatchObject({ stderr: 'oops\n', exitCode: 7 })
  })

  it('reaps an orphan that exits, so a check that a subprocess is gone sees it gone', async () => {
    const result = await sh(
      "sh -c 'sleep 1 & echo $!' > /tmp/orphan; sleep 2; kill -0 $(cat /tmp/orphan) 2>/dev/null && echo alive || echo gone",
    )
    expect(result.stdout).toBe('gone\n')
  })

  it('lets a client reach a server that listens on localhost, as on a hosted runner', async () => {
    const result = await sh(
      `node -e "const s=require('http').createServer((q,r)=>r.end('ok')).listen(5173,'localhost',async()=>{console.log(await (await fetch('http://localhost:5173')).text());process.exit(0)})"`,
    )
    expect(result).toMatchObject({ stdout: 'ok\n', exitCode: 0 })
  })

  it('runs the declared package manager, whatever its version, in a child with only PATH and HOME and no network', async () => {
    // A version the image does not carry: the run prepares it before the checks, with the registry reachable.
    const version = '10.34.1'
    await sandbox.backend.uploadFile(
      '/tmp/pm-repo/package.json',
      JSON.stringify({ name: 'pm', packageManager: `pnpm@${version}` }),
    )
    await prepareDeclaredPackageManager(sandbox.backend, '/tmp/pm-repo')
    await sandbox.updateEgress?.(NO_REGISTRY)
    try {
      const refused = await sh('curl -sS -m 15 -o /dev/null https://registry.npmjs.org/pnpm')
      expect(refused.exitCode).not.toBe(0)
      const child = `const {execFileSync}=require('child_process');const env={PATH:process.env.PATH,HOME:process.env.HOME};console.log(execFileSync('pnpm',['--version'],{env,cwd:'/tmp/pm-repo'}).toString().trim())`
      expect(await sh(`node -e "${child}"`)).toMatchObject({ stdout: `${version}\n`, exitCode: 0 })
      // The image's own version needs no preparation at all.
      await sandbox.backend.uploadFile(
        '/tmp/pm-image/package.json',
        JSON.stringify({ name: 'pm', packageManager: `pnpm@${SANDBOX_TOOLCHAIN.pnpm}` }),
      )
      const image = child.replace('/tmp/pm-repo', '/tmp/pm-image')
      expect((await sh(`node -e "${image}"`)).stdout).toBe(`${SANDBOX_TOOLCHAIN.pnpm}\n`)
    } finally {
      await sandbox.updateEgress?.(ORIGINAL_EGRESS)
    }
  }, 300_000)

  it('stops a command that outlives its timeout, and says so', async () => {
    const result = await sh('sleep 30', 2_000)
    expect(result).toMatchObject({ exitCode: 124, timedOut: true })
  })

  it('writes a file anywhere the user may, without the path or the content reaching a shell', async () => {
    await sandbox.backend.uploadFile(
      '/tmp/dir with space/it$s "quoted".txt',
      'a\nb $(touch /tmp/pwned)\n',
    )
    expect((await sh('cat "/tmp/dir with space/it\\$s \\"quoted\\".txt"')).stdout).toBe(
      'a\nb $(touch /tmp/pwned)\n',
    )
    expect((await sh('test -e /tmp/pwned && echo PWNED || echo ok')).stdout).toBe('ok\n')
  })

  it('reaches a domain on the allowlist over https, with the proxy certificate trusted', async () => {
    const curl = await sh(
      'curl -s -o /dev/null -w "%{http_code}" https://registry.npmjs.org/left-pad',
    )
    expect(curl.stdout).toBe('200')
    const node = await sh(
      `node -e "fetch('https://registry.npmjs.org/left-pad').then(r => console.log(r.status))"`,
    )
    expect(node.stdout.trim()).toBe('200')
    const git = await sh('git ls-remote https://github.com/getloopscale/loopzero-sdk.git HEAD')
    expect(git.exitCode).toBe(0)
    expect(git.stdout).toMatch(/^[0-9a-f]{40}\tHEAD/)
  }, 120_000)

  it('refuses every other domain, however it is asked', async () => {
    expect(
      (await sh('curl -s -o /dev/null -w "%{http_code}" https://example.com/')).stdout,
    ).not.toBe('200')
    expect(
      (
        await sh('curl -s -m 8 --noproxy "*" https://example.com/ -o /dev/null; echo $?')
      ).stdout.trim(),
    ).not.toBe('0')
    expect(
      (await sh('curl -s -m 8 --noproxy "*" http://1.1.1.1/ -o /dev/null; echo $?')).stdout.trim(),
    ).not.toBe('0')
    const node = await sh(
      `node -e "fetch('https://example.com').then(r => console.log(r.status), e => console.log('refused'))"`,
    )
    expect(node.stdout.trim()).not.toBe('200')
  }, 120_000)

  it('attaches the headers of a rule outside the sandbox, so the secret is never inside it', async () => {
    const reply = await sh(`curl -s https://${ECHO}/headers -H 'authorization: forged'`)
    expect(JSON.parse(reply.stdout).headers.authorization).toBe('Bearer the-real-secret')
    // Over plain HTTP anyone on the way would read it, so the proxy attaches nothing there.
    const plain = await sh(`curl -s http://${ECHO}/headers`)
    expect(plain.stdout).not.toContain('the-real-secret')
    const inside = await sh(
      'env; cat /home/node/factory-ca-bundle.pem | head -c 0; grep -rl the-real-secret /home /tmp /work 2>/dev/null; true',
    )
    expect(inside.stdout).not.toContain('the-real-secret')
  })

  it('keeps the downloads of a repository for its next sandbox, and gives them to no other repository', async () => {
    const key = `e2e-${Date.now()}`
    const make = (cacheKey: string) =>
      createIsolatedSandbox(dockerSandboxProvider(), {
        timeoutMs: 5 * 60_000,
        cacheKey,
        egress: [{ domain: 'registry.npmjs.org' }],
      })
    const first = await make(key)
    expect(
      (
        await first.backend.execute(
          `mkdir -p p && cd p && echo '{"packageManager":"pnpm@10.34.1"}' > package.json && pnpm store path && echo kept > /cache/marker`,
          { timeoutMs: 90_000 },
        )
      ).stdout,
    ).toContain('/cache/pnpm')
    await first.stop()

    const second = await make(key)
    expect((await second.backend.execute('cat /cache/marker', { timeoutMs: 30_000 })).stdout).toBe(
      'kept\n',
    )
    await second.stop()

    const other = await make(`${key}-other`)
    expect(
      (await other.backend.execute('cat /cache/marker 2>&1; true', { timeoutMs: 30_000 })).stdout,
    ).toContain('No such file')
    await other.stop()
  }, 180_000)

  it('is gone, with its proxy and its network, once it is stopped', async () => {
    const temporary = await createIsolatedSandbox(dockerSandboxProvider(), {
      timeoutMs: 5 * 60_000,
      egress: [{ domain: 'registry.npmjs.org' }],
    })
    const before = await listed()
    expect(before.length).toBeGreaterThanOrEqual(2)
    await temporary.stop()
    const after = await listed()
    expect(after.length).toBe(before.length - 2)
  }, 120_000)

  it('removes what an earlier process left behind once it is old enough, and nothing younger', async () => {
    expect(await removeStaleSandboxes(60 * 60_000)).toBe(0)
    expect((await listed()).length).toBeGreaterThanOrEqual(2)
  })
})

async function listed(): Promise<string[]> {
  const { execFileSync } = await import('node:child_process')
  return execFileSync(
    'docker',
    ['ps', '-a', '--filter', 'label=loopfactory.sandbox', '--format', '{{.Names}}'],
    {
      encoding: 'utf8',
    },
  )
    .split('\n')
    .filter(Boolean)
}

// A repository set to the browser image: a check that starts a headless browser and loads a local page passes
// with the egress allowlist unchanged. Opt-in, because it builds the browser image on first use.
describe.runIf(process.env.FACTORY_BROWSER_E2E === '1')('the browser image', () => {
  it('loads a local page in headless chromium under the same allowlist', async () => {
    const browser = await createIsolatedSandbox(dockerSandboxProvider(), {
      timeoutMs: 10 * 60_000,
      egress: ORIGINAL_EGRESS,
      image: 'browser',
    })
    try {
      await browser.backend.execute(
        `mkdir -p /tmp/site && echo '<title>hello</title>' > /tmp/site/index.html`,
        { timeoutMs: 10_000 },
      )
      const run = await browser.backend.execute(
        `chromium --headless --no-sandbox --disable-gpu --dump-dom file:///tmp/site/index.html`,
        { timeoutMs: 120_000 },
      )
      expect(run.exitCode).toBe(0)
      expect(run.stdout).toContain('<title>hello</title>')
    } finally {
      await browser.stop()
    }
  }, 600_000)
})

// A repository set to the go image: its unit tests and linters run with the Go module proxy and checksum database
// as the only Go domains, with no credential. Opt-in, because it builds the go image on first use.
describe.runIf(process.env.FACTORY_GO_E2E === '1')('the go image', () => {
  it('runs go version, go test ./... on a small module with a dependency, task and golangci-lint', async () => {
    const go = await createIsolatedSandbox(dockerSandboxProvider(), {
      timeoutMs: 10 * 60_000,
      egress: [{ domain: 'github.com' }, ...imageEgress('go')],
      cacheKey: 'factory-go-e2e',
      image: 'go',
    })
    const run = (command: string) => go.backend.execute(command, { timeoutMs: 300_000 })
    try {
      const version = await run('go version')
      expect(version.exitCode).toBe(0)
      expect(version.stdout).toContain(`go${SANDBOX_TOOLCHAIN.go}`)

      const setup = await run(
        [
          'mkdir -p /tmp/gomod && cd /tmp/gomod',
          `printf 'module example.com/hello\\n\\ngo 1.22\\n' > go.mod`,
          `printf 'package hello\\n\\nimport "rsc.io/quote/v4"\\n\\nfunc Hello() string { return quote.Go() }\\n' > hello.go`,
          `printf 'package hello\\n\\nimport "testing"\\n\\nfunc TestHello(t *testing.T) {\\n\\tif Hello() == "" {\\n\\t\\tt.Fatal("empty")\\n\\t}\\n}\\n' > hello_test.go`,
          // The dependency comes through proxy.golang.org and is checked against sum.golang.org.
          'go mod tidy',
        ].join(' && '),
      )
      expect(setup.exitCode, setup.stderr).toBe(0)
      const test = await run('cd /tmp/gomod && go test ./...')
      expect(test.exitCode, test.stderr).toBe(0)
      expect(test.stdout).toContain('ok')

      const lint = await run('cd /tmp/gomod && golangci-lint run ./...')
      expect(lint.exitCode, lint.stdout + lint.stderr).toBe(0)
      expect((await run('task --version')).stdout).toContain(SANDBOX_TOOLCHAIN.task)
      expect((await run('golangci-lint --version')).stdout).toContain(
        SANDBOX_TOOLCHAIN.golangciLint,
      )
      expect((await run('helm version --short')).stdout).toContain(`v${SANDBOX_TOOLCHAIN.helm}`)
      const truffle = await run('trufflehog --version 2>&1')
      expect(truffle.stdout + truffle.stderr).toContain(SANDBOX_TOOLCHAIN.trufflehog)
      expect((await run('/usr/local/kubebuilder/bin/kube-apiserver --version')).stdout).toContain(
        `v${SANDBOX_TOOLCHAIN.envtest}`,
      )
      expect((await run('helmfile --version')).stdout).toContain(SANDBOX_TOOLCHAIN.helmfile)
      const promtool = await run('promtool --version 2>&1')
      expect(promtool.stdout + promtool.stderr).toContain(SANDBOX_TOOLCHAIN.promtool)
      expect((await run('untt --help')).exitCode).toBe(0)
      expect((await run("python3 -c 'import yaml'")).exitCode).toBe(0)
    } finally {
      await go.stop()
    }
  }, 600_000)
})
