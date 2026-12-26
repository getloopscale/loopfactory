import { randomUUID } from 'node:crypto'

import { SandboxBackend, shellEscapePosix } from 'loopzero-agents/sandbox'
import {
  ALL_TRAFFIC,
  CommandExitError,
  FileNotFoundError,
  Sandbox,
  SandboxNotRunningError,
  SandboxUnreachableError,
  Template,
  TimeoutError,
  type SandboxNetworkOpts,
  type SandboxNetworkRule,
} from 'e2b'

import { providerKey, sandboxKey } from './provider-keys'
import { lineSplitter } from './docker-sandbox'
import {
  isDroppedStream,
  outputFiles,
  recordedExitCode,
  waitAfterDrop,
  wrapCommand,
} from './e2b-reattach'
import { E2B_BROWSER_TEMPLATE, E2B_GO_TEMPLATE, E2B_TEMPLATE } from './e2b-template'
import { SANDBOX_TOOLCHAIN } from './sandbox-toolchain'
import type {
  ExecuteResult,
  IsolatedSandbox,
  IsolatedSandboxProvider,
  ListedSandbox,
  ListedSnapshot,
  SandboxFile,
  SandboxSpec,
  StopOptions,
  StreamingOptions,
  Terminal,
  TerminalOptions,
} from './sandbox'
import { assertIsolated, terminalOutput } from './sandbox'
import { THIS_PROCESS } from './sandbox-lease'
import { E2B_SANDBOX_LIMIT, metadataFor } from './sandbox-reaper'

/** The exit code the LoopZero backends report for a command that hit its timeout. */
const TIMED_OUT = 124
/** The user and directory the image is built for (ops/sandbox/Dockerfile). */
const USER = 'node'
const WORKDIR = '/work'
const DEFAULT_COMMAND_MS = 10 * 60_000
/** The most files one request writes, so a large knowledge base never becomes one unbounded request. */
export const UPLOAD_BATCH = 200

/**
 * The longest a sandbox may live on E2B's free plan. A run asks for more (`DEFAULT_TIMEOUTS.sandboxMs`), so
 * the provider says so and the run plans its agent passes against this instead. `E2B_MAX_SESSION_MS`
 * raises it on a plan that allows more (Pro allows 24 hours).
 */
export const E2B_FREE_SESSION_MS = 60 * 60_000

/**
 * E2B does not apply the `ENV` lines of the Dockerfile a template is built from, so the sandbox gets them
 * here. `NODE_EXTRA_CA_CERTS` makes Node trust the egress proxy that attaches the credentials: E2B adds its
 * certificate to the system store, which curl and git read and Node does not.
 */
export const SANDBOX_ENV: Record<string, string> = {
  HOME: `/home/${USER}`,
  CI: 'true',
  COREPACK_HOME: '/cache/corepack',
  NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt',
  // A native module with no prebuilt binary (better-sqlite3, node-pty) is compiled by node-gyp, which downloads
  // Node's headers from nodejs.org, a domain no run allows. The image has them: the Docker provider never
  // noticed, because its shared package cache kept the modules it had built.
  npm_config_nodedir: SANDBOX_TOOLCHAIN.nodeHeadersDir,
}

/** What the browser image's Dockerfile sets and E2B does not apply: a check finds Chromium instead of downloading one. */
export const BROWSER_ENV: Record<string, string> = {
  CHROME_BIN: '/usr/bin/chromium',
  PUPPETEER_EXECUTABLE_PATH: '/usr/bin/chromium',
  PUPPETEER_SKIP_DOWNLOAD: '1',
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: '/usr/bin/chromium',
}

/** The environment of a sandbox of an image. */
type TagReader = (name: string) => Promise<{ tag: string }[]>

/**
 * Whether a template of the form `name:tag` has that tag on the account. Reads the tags of the name, which a
 * lookup of the alias cannot say (it answers true for a 403, a template of another team). A 404 is a template
 * that is not there; any other failure (a key, the network, a 403) throws, so the caller says it does not know.
 */
export async function templateTagExists(template: string, getTags: TagReader): Promise<boolean> {
  const at = template.lastIndexOf(':')
  const name = at < 0 ? template : template.slice(0, at)
  const tag = at < 0 ? 'default' : template.slice(at + 1)
  try {
    return (await getTags(name)).some((found) => found.tag === tag)
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 404) return false
    throw error
  }
}

/**
 * The go image needs no variables of its own: its Go settings are in the user's `go env` file and its tools in
 * /usr/local/bin, which E2B keeps although it drops the Dockerfile's `ENV`.
 */
export function envFor(image?: SandboxSpec['image']): Record<string, string> {
  return image === 'browser' ? { ...SANDBOX_ENV, ...BROWSER_ENV } : SANDBOX_ENV
}

/** The template an image starts from. */
export const templateFor = (image?: SandboxSpec['image']) =>
  image === 'browser' ? E2B_BROWSER_TEMPLATE : image === 'go' ? E2B_GO_TEMPLATE : E2B_TEMPLATE

/**
 * The egress policy for a spec: only the listed domains, everything else denied, and the headers of a rule
 * attached by E2B's egress proxy outside the sandbox (credential brokering), so the secret never exists in
 * it. E2B also lets the sandbox reach its DNS server (8.8.8.8) whenever a domain is listed; a name resolves,
 * but a connection to anything unlisted is refused.
 */
export function networkFor(spec: SandboxSpec): SandboxNetworkOpts {
  const rules: Record<string, SandboxNetworkRule[]> = {}
  for (const { domain, headers } of spec.egress) {
    if (headers) rules[domain] = [{ transform: { headers } }]
  }
  return { allowOut: spec.egress.map((rule) => rule.domain), denyOut: [ALL_TRAFFIC], rules }
}

/** What E2B writes: text as it is, bytes as an `ArrayBuffer`. */
const uploadData = (content: string | Buffer) =>
  typeof content === 'string' ? content : new Uint8Array(content).buffer

/** Where a wrapped command keeps its output, one directory per command; the sandbox's disk goes with it. */
const OUTPUT_ROOT = '/tmp/factory-commands'

/** The clock and the pause the reattach waits with, replaced in tests. */
export type Timing = { now(): number; sleep(ms: number): Promise<void> }

const realTiming: Timing = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/**
 * A `SandboxBackend` over an E2B sandbox, here because the SDK ships none. The contract can state an egress policy
 * but not enforce one, attach credentials outside, renew them or snapshot a disk, so those live beside it. A command that fails comes back with its exit
 * code; E2B throws for it, and for a timeout, which becomes exit 124.
 */
export class E2BBackend extends SandboxBackend {
  constructor(
    private readonly sandbox: Pick<Sandbox, 'commands' | 'files'> & Partial<Pick<Sandbox, 'pty'>>,
    private readonly timing: Timing = realTiming,
    private readonly env: Record<string, string> = SANDBOX_ENV,
  ) {
    super()
  }

  async execute(command: string, opts: { timeoutMs?: number } = {}) {
    return this.run(command, opts.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_COMMAND_MS)
  }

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
   * `command` under a pseudo-terminal of E2B's `pty`. The terminal is a shell that
   * `exec`s the command, so the session ends with it. The command is a string the factory built, quoted here.
   */
  openTerminal = async (command: string, opts: TerminalOptions): Promise<Terminal> => {
    const pty = this.sandbox.pty
    if (!pty) throw new Error('this E2B sandbox has no pseudo-terminal')
    const output = terminalOutput()
    const handle = await pty.create({
      cols: opts.cols,
      rows: opts.rows,
      user: USER,
      cwd: opts.cwd ?? WORKDIR,
      envs: { ...this.env, TERM: 'xterm-256color' },
      timeoutMs: 0,
      onData: output.emit,
    })
    const encoder = new TextEncoder()
    let ended = false
    const finished = handle
      .wait()
      .then((done) => ({ exitCode: done.exitCode }))
      .catch((error: unknown) => {
        if (error instanceof CommandExitError) return { exitCode: error.exitCode }
        throw error
      })
      .finally(() => {
        ended = true
      })
    await pty.sendInput(handle.pid, encoder.encode(`exec sh -c ${shellEscapePosix(command)}\n`))
    return {
      write: async (data) => {
        const bytes = typeof data === 'string' ? encoder.encode(data) : data
        if (!ended) void pty.sendInput(handle.pid, bytes).catch(() => {})
      },
      resize: async (cols, rows) => {
        if (!ended) await pty.resize(handle.pid, { cols, rows })
      },
      onData: output.onData,
      wait: () => finished,
      kill: async () => {
        if (!ended) await pty.kill(handle.pid).catch(() => false)
      },
    }
  }

  /**
   * E2B writes a file as root and hands it to the user, and the sandbox's kernel forbids root to open a file
   * another user owns in a sticky directory (`fs.protected_regular`), so writing `/tmp/factory-prompt.md` a
   * second time failed a rework with "permission denied". The file is removed first.
   */
  async uploadFile(path: string, content: string | Buffer) {
    const removed = await this.run(`rm -f -- ${shellEscapePosix(path)}`, DEFAULT_COMMAND_MS)
    if (removed.exitCode !== 0) {
      throw new Error(`cannot replace ${path} in the sandbox: ${removed.stderr.trim()}`)
    }
    await this.sandbox.files.write(path, uploadData(content), { user: USER })
  }

  /** The bytes of a file in the sandbox, read through the provider's file API, never through a command's output. */
  async downloadFile(path: string): Promise<Buffer> {
    const bytes = await this.sandbox.files.read(path, { format: 'bytes', user: USER })
    return Buffer.from(bytes)
  }

  /**
   * Writes files that do not exist yet, as the image user, `UPLOAD_BATCH` at a time: each batch is one request,
   * where `uploadFile` is a command and a request per file.
   */
  async uploadFiles(files: readonly SandboxFile[]) {
    for (let at = 0; at < files.length; at += UPLOAD_BATCH) {
      const batch = files
        .slice(at, at + UPLOAD_BATCH)
        .map(({ path, content }) => ({ path, data: uploadData(content) }))
      await this.sandbox.files.write(batch, { user: USER })
    }
  }

  private async run(
    command: string,
    timeoutMs: number,
    onStdout?: (chunk: string) => void,
  ): Promise<ExecuteResult> {
    try {
      return await this.follow(command, timeoutMs, onStdout)
    } catch (error) {
      if (error instanceof CommandExitError) {
        return {
          stdout: error.stdout,
          stderr: error.stderr,
          exitCode: error.exitCode,
          timedOut: false,
        }
      }
      // A sandbox that stopped or cannot be reached is not a slow command: it fails the run, loudly.
      const gone =
        error instanceof SandboxNotRunningError || error instanceof SandboxUnreachableError
      if (error instanceof TimeoutError && !gone) {
        return {
          stdout: '',
          stderr: `timed out after ${timeoutMs} ms`,
          exitCode: TIMED_OUT,
          timedOut: true,
        }
      }
      throw error
    }
  }

  /**
   * Starts the command in the background, in a wrapper that keeps its output in files, and waits for it. When
   * the stream drops while the sandbox still answers (#41), the command is most likely still running: the
   * wait reattaches to it by pid, within the same `timeoutMs`, and the result comes from the files, so it
   * holds the whole output and not only what arrived after the reconnect.
   */
  private async follow(
    command: string,
    timeoutMs: number,
    onStdout?: (chunk: string) => void,
  ): Promise<ExecuteResult> {
    const deadline = this.timing.now() + timeoutMs
    const dir = `${OUTPUT_ROOT}/${randomUUID()}`
    let delivered = 0
    const deliver = (chunk: string) => {
      delivered += chunk.length
      onStdout?.(chunk)
    }
    const handle = await this.sandbox.commands.run(wrapCommand(command, dir), {
      background: true,
      user: USER,
      cwd: WORKDIR,
      timeoutMs,
      ...(onStdout ? { onStdout: deliver } : {}),
    })
    try {
      const done = await handle.wait()
      return { stdout: done.stdout, stderr: done.stderr, exitCode: done.exitCode, timedOut: false }
    } catch (error) {
      if (!isDroppedStream(error)) throw error
      await waitAfterDrop(handle.pid, error, {
        wait: async (remaining) =>
          (await this.sandbox.commands.connect(handle.pid, { timeoutMs: remaining })).wait(),
        now: this.timing.now,
        sleep: this.timing.sleep,
        deadline,
      })
      const result = await this.readOutput(handle.pid, dir)
      // The watcher missed what came while the stream was down: it gets the rest, in order, at the end.
      if (onStdout && result.stdout.length > delivered) onStdout(result.stdout.slice(delivered))
      return result
    }
  }

  private async readOutput(pid: number, dir: string): Promise<ExecuteResult> {
    const files = outputFiles(dir)
    const read = (path: string) => this.sandbox.files.read(path, { user: USER })
    const written = await read(files.exit).catch((error: unknown) => {
      if (error instanceof FileNotFoundError) return undefined
      throw error
    })
    const exitCode = recordedExitCode(pid, written)
    const [stdout, stderr] = await Promise.all([read(files.stdout), read(files.stderr)])
    return { stdout, stderr, exitCode, timedOut: false }
  }
}

/**
 * Wraps a running sandbox. `gone` runs once, after the sandbox stops for good (stopped, or saved to a snapshot
 * and stopped), so a sandbox restored from a snapshot can free it: E2B refuses to delete a snapshot while a
 * sandbox started from it runs. A stop with `keepOrigin` tells `gone` to keep it, since nothing replaced it.
 */
const wrap = (
  sandbox: Sandbox,
  spec: SandboxSpec,
  gone: (keepOrigin: boolean) => Promise<void> = async () => {},
): IsolatedSandbox => {
  let after: Promise<void> | undefined
  const end = async (options?: StopOptions) => {
    await sandbox.kill()
    await (after ??= gone(options?.keepOrigin === true))
  }
  return {
    id: sandbox.sandboxId,
    backend: new E2BBackend(sandbox, undefined, envFor(spec.image)),
    stop: end,
    snapshot: async () => {
      const { snapshotId } = await sandbox.createSnapshot()
      await end()
      return snapshotId
    },
    updateEgress: async (egress) => {
      const next = { ...spec, egress }
      assertIsolated(next)
      // Replaces every rule, so the update carries the whole policy, the deny included.
      await sandbox.updateNetwork(networkFor(next))
    },
  }
}

/** How long a sandbox may live on this account: the free plan's hour unless `E2B_MAX_SESSION_MS` says more. */
export function e2bMaxSessionMs(env: NodeJS.ProcessEnv = process.env): number {
  const set = Number(env.E2B_MAX_SESSION_MS)
  return Number.isFinite(set) && set > 0 ? set : E2B_FREE_SESSION_MS
}

/** What a sandbox is created with, the owner included, so a listing says who it belongs to. */
export function sandboxOptions(spec: SandboxSpec, env: NodeJS.ProcessEnv = process.env) {
  return {
    apiKey: sandboxKey('e2b', env),
    timeoutMs: Math.min(spec.timeoutMs, e2bMaxSessionMs(env)),
    envs: envFor(spec.image),
    network: networkFor(spec),
    metadata: metadataFor(spec.owner, THIS_PROCESS),
  }
}

/** How many sandboxes the account allows at once: 10 unless `E2B_MAX_SANDBOXES` says its plan allows more. */
export function e2bSandboxLimit(env: NodeJS.ProcessEnv = process.env): number {
  const set = Number(env.E2B_MAX_SANDBOXES)
  return Number.isInteger(set) && set > 0 ? set : E2B_SANDBOX_LIMIT
}

/** Needs `E2B_API_KEY`, and the template built by `pnpm e2b:template`. */
export function e2bSandboxProvider(env: NodeJS.ProcessEnv = process.env): IsolatedSandboxProvider {
  const maxSessionMs = e2bMaxSessionMs(env)
  const options = (spec: SandboxSpec) => sandboxOptions(spec, env)
  const remove = (snapshotId: string) =>
    Sandbox.deleteSnapshot(snapshotId, { apiKey: providerKey('e2b', env) }).then(() => {})
  // Snapshots a sandbox of this process was restored from. Deleting one now would fail; the sandbox deletes
  // it when it stops, which is what a caller asking for the deletion wants.
  const restoredFrom = new Set<string>()
  return {
    name: 'e2b',
    maxSessionMs,
    maxSandboxes: e2bSandboxLimit(env),
    async listSandboxes() {
      const paginator = Sandbox.list({ apiKey: providerKey('e2b', env) })
      const found: ListedSandbox[] = []
      while (paginator.hasNext) {
        for (const info of await paginator.nextItems()) {
          found.push({
            id: info.sandboxId,
            startedAt: info.startedAt,
            metadata: info.metadata ?? {},
          })
        }
      }
      return found
    },
    async listSnapshots() {
      // E2B says neither when a snapshot was taken nor how large it is, so both are left out. Its documentation
      // (docs.e2b.dev/sandbox/snapshots, read 2026-11-29) calls a snapshot "a persistent point-in-time capture of a
      // running sandbox", states no expiry, TTL or automatic deletion, and documents only `Sandbox.deleteSnapshot`,
      // so one whose delete failed stays at the provider until it is listed here and someone deletes it.
      const paginator = Sandbox.listSnapshots({ apiKey: providerKey('e2b', env) })
      const found: ListedSnapshot[] = []
      while (paginator.hasNext) {
        for (const info of await paginator.nextItems()) found.push({ id: info.snapshotId })
      }
      return found
    },
    async killSandbox(id) {
      await Sandbox.kill(id, { apiKey: providerKey('e2b', env) })
    },
    async reconnect(sandboxId, spec) {
      return wrap(await Sandbox.connect(sandboxId, { apiKey: sandboxKey('e2b', env) }), spec)
    },
    async imageAvailable(image) {
      return templateTagExists(templateFor(image), (name) =>
        Template.getTags(name, { apiKey: providerKey('e2b', env) }),
      )
    },
    async create(spec) {
      return wrap(await Sandbox.create(templateFor(spec.image), options(spec)), spec)
    },
    async restore(snapshotId, spec) {
      const sandbox = await Sandbox.create(snapshotId, options(spec))
      restoredFrom.add(snapshotId)
      return wrap(sandbox, spec, async (keepOrigin) => {
        restoredFrom.delete(snapshotId)
        if (!keepOrigin) await remove(snapshotId)
      })
    },
    async deleteSnapshot(snapshotId) {
      if (!restoredFrom.has(snapshotId)) await remove(snapshotId)
    },
  }
}
