import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'

import pg from 'pg'

import { CONSOLE_PREFIX } from '../server/trace/contract'

/**
 * A real LoopTrace for the drills of `*.looptrace.test.ts`: the published image, pinned by digest, run with Docker
 * on the host network against a database of its own on the server `DATABASE_URL` names. Nothing here is a fake:
 * the monitors are evaluated by LoopTrace's own daemon and the webhooks are signed and sent by its own sender.
 *
 * The image is the release the factory's production LoopTrace runs. Move it with LoopTrace's releases, by digest:
 * `docker buildx imagetools inspect ghcr.io/getloopscale/looptrace:<version>`.
 */
export const LOOPTRACE_IMAGE =
  'ghcr.io/getloopscale/looptrace:0.72.0@sha256:c1e9a3fd6f58d6ca90f94a04e46dc8cc81c87d27f05ce55a096375395e701b4f'

const run = promisify(execFile)

const docker = (args: string[], env?: NodeJS.ProcessEnv) =>
  run('docker', args, { env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 })

/** A port the kernel just handed out, free for the container to bind on the host network. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

export async function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { server, origin: `http://127.0.0.1:${port}` }
}

export const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })

export async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

/** The scopes of the factory's main console key: never `observability:delete` (#1925). */
export const MAIN_SCOPES = ['observability:read', 'observability:write'] as const
/** The scopes of the factory's delete key, `FACTORY_TRACE_DELETE_TOKEN`. */
export const DELETE_SCOPES = ['observability:delete'] as const

export type RealLoopTrace = {
  /** LoopTrace's own origin, where it mounts `/v1/*`. */
  origin: string
  /** The console base the factory is configured with: `<edge>/v1/lens`, rewritten to `/v1/*` like the console's edge. */
  base: string
  /** LoopTrace's database, for waiting on what its daemon does (never for an assertion of the factory's). */
  db: pg.Pool
  /**
   * A workspace key with the given scopes: by default those of the factory's main console key, read and write. The
   * delete key is minted with `DELETE_SCOPES` (#1925).
   */
  mintKey(workspace: string, scopes?: readonly string[]): Promise<string>
  logs(): Promise<string>
  stop(): Promise<void>
}

/**
 * Starts LoopTrace and the edge in front of it. `allowedHosts` is `LOOPTRACE_WEBHOOK_ALLOWED_HOSTS`, the hosts a
 * monitor's webhook may reach over plain HTTP. Throws, with the container's log, when it does not become ready.
 */
export async function startLoopTrace(options: { allowedHosts: string[] }): Promise<RealLoopTrace> {
  const raw = process.env.DATABASE_URL
  const server = raw ? new URL(raw) : undefined
  if (!server?.pathname.slice(1).endsWith('_test')) {
    throw new Error(
      'the LoopTrace drill needs DATABASE_URL, pointed at a _test database by the setup file',
    )
  }
  const name = `looptrace_drill_${process.pid}_test`
  const admin = new pg.Client({ connectionString: server.toString() })
  await admin.connect()
  try {
    await admin.query(`drop database if exists "${name}" with (force)`)
    await admin.query(`create database "${name}"`)
  } finally {
    await admin.end()
  }
  const looptraceUri = new URL(server)
  looptraceUri.pathname = `/${name}`

  const port = await freePort()
  const container = `loopfactory-looptrace-drill-${process.pid}`
  const bootstrap = `drill_${randomBytes(24).toString('hex')}`
  // The secrets go by name from this process's environment, never in the command line.
  await docker(
    [
      'run',
      '--detach',
      '--rm',
      '--name',
      container,
      '--network',
      'host',
      '--env',
      `LOOPTRACE_PORT=${port}`,
      '--env',
      'LOOPTRACE_PG_URI',
      '--env',
      'LOOPTRACE_REQUIRE_CREDENTIAL=1',
      '--env',
      'LOOPTRACE_PLATFORM_ADMIN_BOOTSTRAP',
      '--env',
      `LOOPTRACE_WEBHOOK_ALLOWED_HOSTS=${options.allowedHosts.join(',')}`,
      LOOPTRACE_IMAGE,
    ],
    { LOOPTRACE_PG_URI: looptraceUri.toString(), LOOPTRACE_PLATFORM_ADMIN_BOOTSTRAP: bootstrap },
  )
  const origin = `http://127.0.0.1:${port}`
  const logs = async () => {
    try {
      const { stdout, stderr } = await docker(['logs', container])
      return `${stdout}${stderr}`
    } catch (error) {
      return `no log: ${String(error)}`
    }
  }
  const db = new pg.Pool({ connectionString: looptraceUri.toString(), max: 2 })
  let edge: Server | undefined
  const stop = async () => {
    if (edge) await close(edge)
    await db.end().catch(() => {})
    await docker(['rm', '--force', container]).catch(() => {})
    const cleanup = new pg.Client({ connectionString: server.toString() })
    await cleanup.connect()
    try {
      await cleanup.query(`drop database if exists "${name}" with (force)`)
    } finally {
      await cleanup.end()
    }
  }

  try {
    const deadline = Date.now() + 120_000
    for (;;) {
      const ready = await fetch(`${origin}/v1/version`).then(
        (r) => r.ok,
        () => false,
      )
      if (ready) break
      if (Date.now() > deadline) {
        throw new Error(`LoopTrace did not become ready in 120 s:\n${await logs()}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }

    // The console's edge: `/v1/lens/*` to LoopTrace's `/v1/*`, and nothing else.
    const front = await listen((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? '/', 'http://edge')
        if (!url.pathname.startsWith(`${CONSOLE_PREFIX}/`)) {
          response.writeHead(404).end()
          return
        }
        const body = await readBody(request)
        const headers: Record<string, string> = {}
        for (const header of ['authorization', 'content-type']) {
          const value = request.headers[header]
          if (typeof value === 'string') headers[header] = value
        }
        const answer = await fetch(
          `${origin}/v1${url.pathname.slice(CONSOLE_PREFIX.length)}${url.search}`,
          {
            method: request.method,
            headers,
            body: body.length > 0 ? new Uint8Array(body) : undefined,
          },
        )
        response.writeHead(answer.status, {
          'content-type': answer.headers.get('content-type') ?? 'application/octet-stream',
        })
        response.end(Buffer.from(await answer.arrayBuffer()))
      })().catch((error: unknown) => {
        response.writeHead(502).end(String(error))
      })
    })
    edge = front.server

    return {
      origin,
      base: `${front.origin}${CONSOLE_PREFIX}`,
      db,
      async mintKey(workspace, scopes = MAIN_SCOPES) {
        const response = await fetch(`${origin}/v1/admin/keys`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${bootstrap}` },
          body: JSON.stringify({
            // The pinned image refuses (400) a key name with characters outside letters, digits and `-`, such
            // as the `:` of a scope, so the name says which key it is in that shape (#1925).
            name: `loopfactory-drill-${workspace}${scopes.includes('observability:delete') ? '-delete' : ''}`,
            scopes,
            workspace_id: workspace,
          }),
        })
        if (!response.ok) throw new Error(`LoopTrace refused a key: ${response.status}`)
        return ((await response.json()) as { secret: string }).secret
      },
      logs,
      stop,
    }
  } catch (error) {
    await stop()
    throw error
  }
}
