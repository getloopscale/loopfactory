import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { SandboxBackend, shellEscapePosix } from 'loopzero-agents/sandbox'

import type {
  ExecuteResult,
  IsolatedSandbox,
  IsolatedSandboxProvider,
  SandboxSpec,
  StreamingOptions,
  Terminal,
  TerminalOptions,
} from './sandbox'
import { MAX_RUN_MS } from './run-limit'
import { assertIsolated, terminalOutput } from './sandbox'

/** The exit code the LoopZero backends report for a command that hit its timeout. */
const TIMED_OUT = 124
const MAX_OUTPUT = 20 * 1024 * 1024

/** Everything this provider creates carries this label, so what a crash left behind can be found. */
const LABEL = 'loopfactory.sandbox'
const IMAGE = 'loopfactory-sandbox:5'

/** The images built on the default one, each from its own Dockerfile in ops/sandbox. */
const DERIVED_IMAGES = {
  browser: { tag: 'loopfactory-sandbox-browser:5', dockerfile: 'Dockerfile.browser' },
  go: { tag: 'loopfactory-sandbox-go:7', dockerfile: 'Dockerfile.go' },
} as const
type DerivedImage = keyof typeof DERIVED_IMAGES
const derived = (image: SandboxSpec['image']): DerivedImage | undefined =>
  image === 'browser' || image === 'go' ? image : undefined

const imageOf = (image: SandboxSpec['image']) => {
  const name = derived(image)
  return name ? DERIVED_IMAGES[name].tag : IMAGE
}
const PROXY_IMAGE = 'mitmproxy/mitmproxy:11'
const CA_VOLUME = 'loopfactory-mitm-ca'
const WORKDIR = '/work'
const USER = 'node'
const CA_BUNDLE = `/home/${USER}/factory-ca-bundle.pem`
const MITM_CA = '/home/mitmproxy/.mitmproxy'

/** The rules the egress proxy of one sandbox enforces. There is no `*`: what is not listed is refused. */
export function egressRules(spec: SandboxSpec): {
  allow: Record<string, { headers?: Record<string, string> }>
} {
  const allow: Record<string, { headers?: Record<string, string> }> = {}
  for (const { domain, headers } of spec.egress) {
    allow[domain.toLowerCase()] = headers ? { headers } : {}
  }
  return { allow }
}

/** The environment that sends everything a tool does through the proxy and makes it trust the proxy's CA. */
export function sandboxEnv(proxy: string): Record<string, string> {
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
    SSL_CERT_FILE: CA_BUNDLE,
    CURL_CA_BUNDLE: CA_BUNDLE,
    GIT_SSL_CAINFO: CA_BUNDLE,
    REQUESTS_CA_BUNDLE: CA_BUNDLE,
    NODE_EXTRA_CA_CERTS: CA_BUNDLE,
    npm_config_cafile: CA_BUNDLE,
    HOME: `/home/${USER}`,
  }
}

export type DockerResult = { stdout: string; stderr: string; code: number }
export type DockerOptions = {
  input?: Buffer
  /** Called with each piece of stdout as it arrives, before the command ends. */
  onStdout?: (chunk: string) => void
}
/** Runs `docker` with these arguments. The provider takes it as a parameter so tests can script it. */
export type Docker = (args: string[], opts?: DockerOptions) => Promise<DockerResult>

/**
 * What a stream printed, held within `max` bytes however much arrives: the first half and the last bytes,
 * with the middle dropped as it comes and a line that says how much went. Nothing is kept whole first.
 */
export class BoundedOutput {
  private readonly head: Buffer[] = []
  private headBytes = 0
  private tail: Buffer[] = []
  private tailBytes = 0
  private dropped = 0
  private readonly headMax: number
  private readonly tailMax: number

  constructor(max: number) {
    this.headMax = Math.floor(max / 2)
    // Room for the line that names the dropped bytes, so the whole stays within `max`.
    this.tailMax = Math.max(0, max - this.headMax - 64)
  }

  push(chunk: Buffer): void {
    const room = this.headMax - this.headBytes
    if (room > 0) {
      const taken = chunk.subarray(0, room)
      this.head.push(taken)
      this.headBytes += taken.length
      chunk = chunk.subarray(taken.length)
    }
    if (chunk.length === 0) return
    this.tail.push(chunk)
    this.tailBytes += chunk.length
    this.trimTail()
  }

  private trimTail(): void {
    while (this.tailBytes > this.tailMax) {
      const first = this.tail[0]!
      const excess = this.tailBytes - this.tailMax
      if (first.length <= excess) {
        this.tail.shift()
        this.tailBytes -= first.length
        this.dropped += first.length
      } else {
        // A copy, so the dropped part of the chunk is not kept alive by a view of it.
        this.tail[0] = Buffer.from(first.subarray(excess))
        this.tailBytes -= excess
        this.dropped += excess
      }
    }
  }

  /** The bytes held now, never more than the bound. */
  held(): number {
    return this.headBytes + this.tailBytes
  }

  toString(): string {
    const head = Buffer.concat(this.head).toString()
    const tail = Buffer.concat(this.tail).toString()
    return this.dropped > 0 ? `${head}\n[${this.dropped} bytes dropped]\n${tail}` : head + tail
  }
}

/** The real runner: `docker` through `start`, its output held within `MAX_OUTPUT` per stream. */
export const runDocker = (
  args: string[],
  opts: DockerOptions = {},
  start: SpawnDocker = (a) => spawn('docker', a, { stdio: ['pipe', 'pipe', 'pipe'] }),
): Promise<DockerResult> =>
  new Promise((done, fail) => {
    const child = start(args)
    const out = new BoundedOutput(MAX_OUTPUT)
    const err = new BoundedOutput(MAX_OUTPUT)
    const decoder = new StringDecoder('utf8')
    child.stdout.on('data', (d: Buffer) => {
      out.push(d)
      opts.onStdout?.(decoder.write(d))
    })
    child.stderr.on('data', (d: Buffer) => err.push(d))
    child.on('error', fail)
    child.on('close', (code: number | null) =>
      done({ stdout: out.toString(), stderr: err.toString(), code: code ?? 1 }),
    )
    child.stdin.end(opts.input)
  })

const realDocker: Docker = (args, opts) => runDocker(args, opts)

/** Starts `docker` with these arguments and keeps its pipes, for a terminal. Replaced in tests. */
export type SpawnDocker = (args: string[]) => ChildProcessWithoutNullStreams

const realSpawn: SpawnDocker = (args) => spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })

/** The file the terminal's command writes its own pid to, so a resize can reach its pseudo-terminal. */
const TERMINAL_PID = '/tmp/.factory-terminal-pid'

const dimension = (n: number): number => {
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error(`bad terminal size ${n}`)
  return n
}

async function must(docker: Docker, args: string[], opts: DockerOptions = {}) {
  const result = await docker(args, opts)
  if (result.code !== 0) {
    throw new Error(
      `docker ${args.slice(0, 2).join(' ')} failed: ${(result.stderr || result.stdout).trim().slice(0, 400)}`,
    )
  }
  return result.stdout
}

/**
 * A `SandboxBackend` over a container. `execute` runs the command through `sh -c` as an ordinary user,
 * in the working directory, and returns the real exit code. The command's own timeout is enforced inside
 * the container with `timeout`, so what it started stops too, and a guard on the `docker exec` client
 * covers a container that stops answering.
 */
const DEFAULT_COMMAND_MS = 10 * 60_000

class DockerBackend extends SandboxBackend {
  /** Set when the sandbox's time limit stopped it: every command after that fails for this reason. */
  private stoppedAtLimitMs?: number

  constructor(
    private readonly docker: Docker,
    private readonly container: string,
    private readonly spawnDocker: SpawnDocker = realSpawn,
  ) {
    // A clone or an install through the proxy takes longer than the 30 seconds the SDK gives a command by
    // default, which is what a microVM's own network needs. The base class fills in its own 30 seconds when
    // given nothing, so the default goes to it too, and `execute` reads the constant, not `this.config`.
    super({ timeoutMs: DEFAULT_COMMAND_MS })
  }

  /** Records that the sandbox was stopped because it reached its limit of `limitMs`. */
  stoppedAtLimit(limitMs: number): void {
    this.stoppedAtLimitMs = limitMs
  }

  async execute(command: string, opts: { timeoutMs?: number } = {}): Promise<ExecuteResult> {
    return this.run(command, opts.timeoutMs ?? DEFAULT_COMMAND_MS)
  }

  /** `execute`, handing over each line of stdout as it arrives. */
  async executeStreaming(command: string, opts: StreamingOptions): Promise<ExecuteResult> {
    const split = lineSplitter(opts.onStdoutLine)
    try {
      return await this.run(command, opts.timeoutMs ?? DEFAULT_COMMAND_MS, (chunk) =>
        split.push(chunk),
      )
    } finally {
      split.end()
    }
  }

  /**
   * `command` under a pseudo-terminal. `docker exec -t` needs a terminal on the
   * host, so the container's own `script` makes one: it runs the command on a pty and relays the bytes through
   * the pipes of an ordinary `docker exec -i`. The command's pid is written to a file, which is how a resize
   * reaches that pty (`stty` on its input, then SIGWINCH).
   */
  openTerminal = async (command: string, opts: TerminalOptions): Promise<Terminal> => {
    const cols = dimension(opts.cols)
    const rows = dimension(opts.rows)
    const inner = `echo $$ > ${TERMINAL_PID}; stty cols ${cols} rows ${rows}; exec sh -c ${shellEscapePosix(command)}`
    const child = this.spawnDocker([
      'exec',
      '-i',
      '-u',
      USER,
      '-w',
      opts.cwd ?? WORKDIR,
      '-e',
      'TERM=xterm-256color',
      this.container,
      'script',
      '-qfc',
      inner,
      '/dev/null',
    ])
    const output = terminalOutput()
    child.stdout.on('data', output.emit)
    child.stderr.on('data', output.emit)
    let ended = false
    const finished = new Promise<{ exitCode: number }>((done) => {
      child.on('error', () => {
        ended = true
        done({ exitCode: 1 })
      })
      child.on('close', (code: number | null) => {
        ended = true
        done({ exitCode: code ?? 1 })
      })
    })
    return {
      write: async (data) => {
        if (!ended) child.stdin.write(data)
      },
      resize: async (c, r) => {
        const width = dimension(c)
        const height = dimension(r)
        if (ended) return
        await this.docker([
          'exec',
          '-u',
          USER,
          this.container,
          'sh',
          '-c',
          `pid=$(cat ${TERMINAL_PID}) && stty cols ${width} rows ${height} < /proc/$pid/fd/0 && kill -WINCH $pid`,
        ])
      },
      onData: output.onData,
      wait: () => finished,
      kill: async () => {
        if (ended) return
        child.stdin.end()
        child.kill('SIGKILL')
        await this.docker([
          'exec',
          '-u',
          USER,
          this.container,
          'sh',
          '-c',
          `kill -HUP $(cat ${TERMINAL_PID}) 2>/dev/null; true`,
        ]).catch(() => undefined)
      },
    }
  }

  private async run(
    command: string,
    timeoutMs: number,
    onStdout?: (chunk: string) => void,
  ): Promise<ExecuteResult> {
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
    const args = [
      'exec',
      '-u',
      USER,
      '-w',
      WORKDIR,
      this.container,
      'timeout',
      '-k',
      '5',
      String(seconds),
      'sh',
      '-c',
      command,
    ]
    const result = await this.docker(args, onStdout ? { onStdout } : {})
    // Docker's own words for a container that is gone ("No such container") do not say why it went.
    if (this.stoppedAtLimitMs !== undefined && result.code !== 0) {
      return {
        stdout: '',
        stderr: this.limitMessage(),
        exitCode: result.code,
        timedOut: false,
      }
    }
    // A command killed with SIGKILL (137) is either one that ignored the timeout or one the kernel killed
    // for the sandbox's memory limit. Docker remembers the second, and it is not a timeout: saying so
    // is the difference between "make it faster" and "give it more memory".
    if (result.code === 137 && (await this.ranOutOfMemory())) {
      return {
        stdout: result.stdout.slice(0, MAX_OUTPUT),
        stderr:
          `${result.stderr}\nout of memory: the sandbox hit its memory limit and a process in it was killed`.slice(
            0,
            MAX_OUTPUT,
          ),
        exitCode: 137,
        timedOut: false,
      }
    }
    const timedOut = result.code === TIMED_OUT || result.code === 137
    return {
      stdout: result.stdout.slice(0, MAX_OUTPUT),
      stderr: (timedOut
        ? `${result.stderr}\ntimed out after ${timeoutMs} ms`
        : result.stderr
      ).slice(0, MAX_OUTPUT),
      exitCode: timedOut ? TIMED_OUT : result.code,
      timedOut,
    }
  }

  private async ranOutOfMemory(): Promise<boolean> {
    const state = await this.docker(['inspect', '-f', '{{.State.OOMKilled}}', this.container])
    return state.stdout.trim() === 'true'
  }

  async uploadFile(path: string, content: string | Buffer) {
    const data = typeof content === 'string' ? Buffer.from(content) : content
    // The path travels as an argument, never inside the shell string.
    await must(
      this.docker,
      [
        'exec',
        '-i',
        '-u',
        USER,
        this.container,
        'sh',
        '-c',
        'mkdir -p "$(dirname "$1")" && cat > "$1"',
        'sh',
        path,
      ],
      { input: data },
    ).catch((error: unknown) => {
      if (this.stoppedAtLimitMs !== undefined)
        throw new Error(this.limitMessage(), { cause: error })
      throw error
    })
  }

  private limitMessage(): string {
    const minutes = Math.round((this.stoppedAtLimitMs ?? 0) / 60_000)
    return `the sandbox reached its ${minutes}-minute limit and was stopped; the run took longer than a run may last`
  }
}

/**
 * Turns pieces of output into whole lines: `push` hands over each line once its end arrived, and `end`
 * the last one, which may have none. Blank lines and the `\r` of a Windows line end are dropped.
 */
export function lineSplitter(onLine: (line: string) => void) {
  let pending = ''
  const emit = (line: string) => {
    const trimmed = line.replace(/\r$/, '')
    if (trimmed) onLine(trimmed)
  }
  return {
    push(chunk: string) {
      const parts = (pending + chunk).split('\n')
      pending = parts.pop() ?? ''
      parts.forEach(emit)
    },
    end() {
      emit(pending)
      pending = ''
    },
  }
}

/** The names of the sandboxes created before `now - maxAgeMs`, from `docker ps` lines "name created-at". */
export function staleNames(listing: string, maxAgeMs: number, now: number): string[] {
  return listing
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, ...rest] = line.split(' ')
      return { name, created: Date.parse(rest.slice(0, 3).join(' ')) }
    })
    .filter(({ created }) => !Number.isNaN(created) && now - created >= maxAgeMs)
    .map(({ name }) => name)
}

const idOf = (name: string) => name.replace(/^factory-(sbx|px)-/, '')

/** The networks no container uses any more: their sandbox and proxy are both gone. */
export function orphanNetworks(networks: string[], containers: string[]): string[] {
  const live = new Set(containers.map(idOf))
  return networks.filter((name) => !live.has(idOf(name)))
}

const lines = (text: string) => text.split('\n').filter(Boolean)

/** Removes what an earlier process left running: it has outlived any timeout a run can have. */
export async function removeStaleSandboxes(
  maxAgeMs: number,
  docker: Docker = realDocker,
  now = Date.now(),
): Promise<number> {
  const listed = await docker([
    'ps',
    '-a',
    '--filter',
    `label=${LABEL}`,
    '--format',
    '{{.Names}} {{.CreatedAt}}',
  ])
  const stale = staleNames(listed.stdout, maxAgeMs, now)
  for (const name of stale) await docker(['rm', '-f', name])
  const names = await docker(['ps', '-a', '--filter', `label=${LABEL}`, '--format', '{{.Names}}'])
  // A run makes its network before its containers, so a network is an orphan only once it is as old as a
  // stale container: a sweep from another run starting at the same moment otherwise removes it.
  const networks = await docker([
    'network',
    'ls',
    '--filter',
    `label=${LABEL}`,
    '--format',
    '{{.Name}} {{.CreatedAt}}',
  ])
  const oldNetworks = staleNames(networks.stdout, maxAgeMs, now)
  for (const name of orphanNetworks(oldNetworks, lines(names.stdout))) {
    await docker(['network', 'rm', name])
  }
  return stale.length
}

const READ_CA = [
  'run',
  '--rm',
  '-v',
  `${CA_VOLUME}:${MITM_CA}`,
  PROXY_IMAGE,
  'cat',
  `${MITM_CA}/mitmproxy-ca-cert.pem`,
]
const MAKE_CA = [
  'run',
  '--rm',
  '-v',
  `${CA_VOLUME}:${MITM_CA}`,
  PROXY_IMAGE,
  'sh',
  '-c',
  `timeout 6 mitmdump --listen-port 18080 --set confdir=${MITM_CA} >/dev/null 2>&1; chmod -R a+rX ${MITM_CA}; true`,
]

/** The CA the proxies sign with, made once and kept in a volume so every sandbox trusts the same one. */
async function readOrMakeCa(docker: Docker): Promise<string> {
  let result = await docker(READ_CA)
  if (!result.stdout.includes('BEGIN CERTIFICATE')) {
    await docker(MAKE_CA)
    result = await docker(READ_CA)
  }
  if (!result.stdout.includes('BEGIN CERTIFICATE'))
    throw new Error('the egress proxy has no CA certificate')
  return result.stdout
}

/** The image of the sandbox, built from ops/sandbox the first time it is needed. */
async function buildImageIfMissing(docker: Docker): Promise<void> {
  if ((await docker(['image', 'inspect', IMAGE])).code === 0) return
  await must(docker, ['build', '-t', IMAGE, resolve(process.cwd(), 'ops/sandbox')])
}

/** An image built on the default one (browser, go), built the first time a repository that chose it needs it. */
async function buildDerivedImageIfMissing(docker: Docker, image: DerivedImage): Promise<void> {
  const { tag, dockerfile } = DERIVED_IMAGES[image]
  if ((await docker(['image', 'inspect', tag])).code === 0) return
  const dir = resolve(process.cwd(), 'ops/sandbox')
  await must(docker, [
    'build',
    '-t',
    tag,
    '--build-arg',
    `BASE=${IMAGE}`,
    '-f',
    resolve(dir, dockerfile),
    dir,
  ])
}

const RULES_PREFIX = 'factory-rules-'

/**
 * The rules go in a directory of their own on the host, named after the sandbox, which the proxy mounts and the
 * sandbox never sees. Only the user of this process may read it: the proxy runs as that user (`proxyUser`).
 */
export function writeRules(root: string, id: string, spec: SandboxSpec): string {
  const dir = join(root, `${RULES_PREFIX}${id}`)
  mkdirSync(dir, { mode: 0o700 })
  chmodSync(dir, 0o700)
  replaceRules(dir, spec)
  return dir
}

/**
 * Writes the rules beside the file and renames them over it. The proxy reads the file again whenever it
 * changes, so it must never see one half written.
 */
function replaceRules(dir: string, spec: SandboxSpec): void {
  const next = join(dir, '.rules.json.next')
  // A file left by a crash keeps its mode through a write, so it goes first.
  rmSync(next, { force: true })
  writeFileSync(next, JSON.stringify(egressRules(spec)), { mode: 0o600 })
  chmodSync(next, 0o600)
  renameSync(next, join(dir, 'rules.json'))
}

/** How long a rules directory no container names is kept: another process may be starting its proxy. */
export const ORPHAN_RULES_MS = 10 * 60_000

/**
 * The rules directories to remove: those whose sandbox id no container carries and that no container mounts
 * (`mounted`, by name), once they are `maxAgeMs` old. One made before directories were named after their
 * sandbox holds no id, so only a container that mounts it keeps it.
 */
export function orphanRules(
  dirs: { name: string; modifiedMs: number }[],
  containers: string[],
  mounted: string[],
  maxAgeMs: number,
  now: number,
): string[] {
  const live = new Set(containers.map(idOf))
  const used = new Set(mounted)
  return dirs
    .filter(({ name }) => name.startsWith(RULES_PREFIX))
    .filter(({ name }) => !live.has(name.slice(RULES_PREFIX.length)) && !used.has(name))
    .filter(({ modifiedMs }) => now - modifiedMs >= maxAgeMs)
    .map(({ name }) => name)
}

/**
 * Removes the rules directories under `root` that no sandbox owns: a sandbox that did not stop cleanly left its
 * credentials there. Nothing is removed when Docker cannot say which containers exist.
 */
export async function removeOrphanRules(
  root: string,
  docker: Docker = realDocker,
  now = Date.now(),
): Promise<string[]> {
  const containers = lines(
    await must(docker, ['ps', '-a', '--filter', `label=${LABEL}`, '--format', '{{.Names}}']),
  )
  const mounted =
    containers.length === 0
      ? []
      : lines(
          await must(docker, [
            'inspect',
            '--format',
            '{{range .Mounts}}{{println .Source}}{{end}}',
            ...containers,
          ]),
        ).map((source) => basename(source))
  const dirs = readdirSync(root)
    .filter((name) => name.startsWith(RULES_PREFIX))
    .flatMap((name) => {
      const stat = lstatSync(join(root, name), { throwIfNoEntry: false })
      return stat?.isDirectory() ? [{ name, modifiedMs: stat.mtimeMs }] : []
    })
  const removed: string[] = []
  for (const name of orphanRules(dirs, containers, mounted, ORPHAN_RULES_MS, now)) {
    try {
      rmSync(join(root, name), { recursive: true, force: true })
      removed.push(name)
    } catch (error) {
      console.warn(JSON.stringify({ event: 'rules_sweep_failed', name, error: String(error) }))
    }
  }
  return removed
}

/**
 * The user the proxy runs as: the one of this process, which alone may read the rules. Where the platform has no
 * user ids, the image's own user.
 */
export function proxyUser(
  ids: { uid?: () => number; gid?: () => number } = {
    uid: process.getuid?.bind(process),
    gid: process.getgid?.bind(process),
  },
): string {
  if (!ids.uid || !ids.gid) return 'mitmproxy'
  return `${ids.uid()}:${ids.gid()}`
}

/** The proxy: the one thing on the sandbox's network that reaches the internet, under the spec's rules. */
export function proxyArgs(name: string, rulesDir: string, user = proxyUser()): string[] {
  return [
    'run',
    '-d',
    '--name',
    name,
    '--label',
    `${LABEL}=1`,
    // The image's own entrypoint changes ownership, which a container with no capabilities cannot do. The
    // user is this process's, the owner of the rules, which nobody else may read.
    '--user',
    user,
    '-e',
    'HOME=/tmp',
    '--entrypoint',
    'mitmdump',
    '--memory',
    '512m',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '-v',
    `${CA_VOLUME}:${MITM_CA}`,
    '-v',
    `${rulesDir}:/rules:ro`,
    '-v',
    `${resolve(process.cwd(), 'ops/sandbox/egress.py')}:/addons/egress.py:ro`,
    PROXY_IMAGE,
    '--listen-port',
    '8080',
    '-s',
    '/addons/egress.py',
    '--set',
    `confdir=${MITM_CA}`,
    '--set',
    'termlog_verbosity=warn',
  ]
}

/** The sandbox: on a network with no way out, no capabilities, and limits on memory, CPU and processes. */
/**
 * The name of the volume that keeps a repository's downloads between its sandboxes: the key made readable,
 * then a hash of the exact key, so two keys that read the same (`org/a-b`, `org-a/b`) get volumes of their own.
 */
export const cacheVolume = (key: string) =>
  `loopfactory-cache-${key.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-')}-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`

export function sandboxArgs(
  name: string,
  net: string,
  env: NodeJS.ProcessEnv,
  cacheKey?: string,
  image?: SandboxSpec['image'],
): string[] {
  const memory = env.FACTORY_SANDBOX_MEMORY ?? '5g'
  return [
    'run',
    '-d',
    // An init reaps what the work leaves behind. Without it an orphan that exits stays a zombie, which
    // `kill(pid, 0)` still finds, so a repository's test that a subprocess is gone fails here and nowhere else.
    '--init',
    '--name',
    name,
    '--label',
    `${LABEL}=1`,
    '--network',
    net,
    '--memory',
    memory,
    '--memory-swap',
    memory,
    '--cpus',
    env.FACTORY_SANDBOX_CPUS ?? '3',
    '--pids-limit',
    '4096',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...(cacheKey ? ['-v', `${cacheVolume(cacheKey)}:/cache`] : []),
    ...Object.entries(sandboxEnv('http://proxy:8080')).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    imageOf(image),
  ]
}

async function waitForProxy(docker: Docker, name: string, sleep: (ms: number) => Promise<void>) {
  for (let tries = 0; tries <= 30; tries++) {
    const ready = await docker([
      'exec',
      '-u',
      USER,
      name,
      'bash',
      '-c',
      'exec 3<>/dev/tcp/proxy/8080',
    ])
    if (ready.code === 0) return
    await sleep(500)
  }
  throw new Error('the egress proxy did not start')
}

/**
 * The hosts file with localhost on 127.0.0.1 alone, as on a hosted runner. Docker also names it on ::1, and
 * in a container with no IPv6 address but loopback a server told to listen on localhost binds ::1 while a
 * client's lookup leaves ::1 out (address configuration), so a test that starts a dev server and fetches it
 * is refused here and nowhere else.
 */
export function localhostOnIpv4(hosts: string): string {
  const lines: string[] = []
  for (const line of hosts.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields[0] !== '::1' || !fields.includes('localhost')) {
      lines.push(line)
      continue
    }
    const others = fields.slice(1).filter((name) => name !== 'localhost')
    if (others.length > 0) lines.push(`::1\t${others.join(' ')}`)
  }
  const named = lines.some((line) => {
    const fields = line.trim().split(/\s+/)
    return fields[0] === '127.0.0.1' && fields.includes('localhost')
  })
  return named ? lines.join('\n') : ['127.0.0.1\tlocalhost', ...lines].join('\n')
}

/** Rewrites the sandbox's hosts file as root, once, before any work runs in it. */
async function pinLocalhost(docker: Docker, name: string) {
  const hosts = await must(docker, ['exec', name, 'cat', '/etc/hosts'])
  await must(docker, ['exec', '-i', '-u', 'root', name, 'sh', '-c', 'cat > /etc/hosts'], {
    input: Buffer.from(localhostOnIpv4(hosts)),
  })
}

/** Makes every tool in the sandbox trust the proxy's CA next to the system's. */
async function trustProxy(docker: Docker, backend: DockerBackend, name: string, ca: string) {
  await backend.uploadFile('/tmp/factory-ca.pem', ca)
  await must(docker, [
    'exec',
    '-u',
    USER,
    name,
    'sh',
    '-c',
    `cat /etc/ssl/certs/ca-certificates.crt /tmp/factory-ca.pem > ${CA_BUNDLE}`,
  ])
}

export type DockerProviderDeps = {
  docker?: Docker
  /** How a terminal's `docker exec` is started; tests replace it. */
  spawn?: SpawnDocker
  env?: NodeJS.ProcessEnv
  sleep?: (ms: number) => Promise<void>
  /** Where the rules directories are made on the host; tests give one of their own. */
  rulesRoot?: string
}

/**
 * Sandboxes as containers on this machine. Each one gets a private network with no way out, and a proxy
 * container that is the only thing on that network that reaches the internet. The proxy enforces the
 * spec's allowlist and attaches the headers of each rule, so a credential never exists in the sandbox, as
 * with a Vercel Sandbox. It cannot save a disk to resume later: a run that asks a question fails, so use it
 * for repositories where the agent never asks.
 */
export function dockerSandboxProvider(deps: DockerProviderDeps = {}): IsolatedSandboxProvider {
  const docker = deps.docker ?? realDocker
  const env = deps.env ?? process.env
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const rulesRoot = deps.rulesRoot ?? tmpdir()
  let image: Promise<void> | undefined
  let ca: Promise<string> | undefined
  const builds: Partial<Record<DerivedImage, Promise<void>>> = {}
  const prepared = (wanted: SandboxSpec['image']) => {
    image ??= buildImageIfMissing(docker).catch((error) => {
      image = undefined
      throw error
    })
    const name = derived(wanted)
    // A derived image is built on the default one, so it waits for that build instead of starting a second.
    if (name) {
      builds[name] ??= image
        .then(() => buildDerivedImageIfMissing(docker, name))
        .catch((error) => {
          delete builds[name]
          throw error
        })
    }
    ca ??= readOrMakeCa(docker).catch((error) => {
      ca = undefined
      throw error
    })
    return Promise.all([image, ca, name ? builds[name] : undefined]).then(([, cert]) => cert)
  }

  return {
    name: 'docker',
    async create(spec: SandboxSpec): Promise<IsolatedSandbox> {
      const cert = await prepared(spec.image)
      // Sweeping what an earlier process left must not stop this run, but a sweep that keeps failing
      // leaves containers running, so it is said out loud. The age is the longest a run may last, not this
      // run's own limit: another run with a longer limit may be alive.
      await removeStaleSandboxes(Math.max(spec.timeoutMs, MAX_RUN_MS) + 10 * 60_000, docker).catch(
        (error) => {
          console.warn(JSON.stringify({ event: 'sandbox_sweep_failed', error: String(error) }))
        },
      )
      await removeOrphanRules(rulesRoot, docker).catch((error) => {
        console.warn(JSON.stringify({ event: 'rules_sweep_failed', error: String(error) }))
      })
      const id = randomBytes(5).toString('hex')
      const net = `factory-sbx-${id}`
      const proxy = `factory-px-${id}`
      const name = `factory-sbx-${id}`
      const rulesDir = writeRules(rulesRoot, id, spec)
      const stop = async () => {
        await docker(['rm', '-f', name, proxy])
        await docker(['network', 'rm', net])
        rmSync(rulesDir, { recursive: true, force: true })
      }
      try {
        await must(docker, ['network', 'create', '--internal', '--label', `${LABEL}=1`, net])
        await must(docker, proxyArgs(proxy, rulesDir))
        await must(docker, ['network', 'connect', '--alias', 'proxy', net, proxy])
        await must(docker, sandboxArgs(name, net, env, spec.cacheKey, spec.image))
        await pinLocalhost(docker, name)
        const backend = new DockerBackend(docker, name, deps.spawn)
        await trustProxy(docker, backend, name, cert)
        await waitForProxy(docker, name, sleep)
        const timer = setTimeout(() => {
          backend.stoppedAtLimit(spec.timeoutMs)
          void stop().catch(() => {})
        }, spec.timeoutMs)
        timer.unref()
        return {
          backend,
          stop: async () => {
            clearTimeout(timer)
            await stop()
          },
          updateEgress: async (egress) => {
            const next = { ...spec, egress }
            assertIsolated(next)
            replaceRules(rulesDir, next)
          },
        }
      } catch (error) {
        await stop().catch(() => {})
        throw error
      }
    },
  }
}
