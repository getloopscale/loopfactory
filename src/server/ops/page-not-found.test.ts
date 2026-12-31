import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * `loopzero start` answered every address that is no file and no API route with the panel and HTTP 200, so
 * /settings showed "Página não encontrada" with a 200 (#1969). `patches/loopzero@0.22.5.patch` makes that fallback
 * answer 404 when no page of `src/app` matches. The test drives the installed, patched request handler, so it fails
 * if a LoopZero upgrade drops the patch.
 */
type IsPage = (url: string) => boolean
type StartModule = {
  createRequestHandler: (ctx: Record<string, unknown>) => RequestListener
  pageMatcherFor: (appDir: string) => IsPage | undefined
}

const PANEL = '<!doctype html><div id="root"></div>'
let clientDir: string
let start: StartModule

async function serve(isPage: IsPage | undefined) {
  const handler = start.createRequestHandler({
    buildCtx: (req: { url?: string }, res: unknown, requestId: string, startTime: number) => ({
      req,
      res,
      url: req.url ?? '/',
      requestId,
      startTime,
      clientDir,
      custom404Html: null,
      cachedRoutes: [],
      cachedActions: [],
      cachedAgents: [],
      loadModule: () => Promise.resolve({}),
      serverDir: resolve('src/server'),
      projectRoot: process.cwd(),
      csrfMode: 'strict',
      rateLimiter: null,
    }),
    securityHeadersConfig: {},
    corsHandler: null,
    ssrRender: null,
    ssrRenderStreaming: null,
    ssrStreamingEnabled: false,
    htmlHead: '',
    htmlTail: '',
    indexHtml: PANEL,
    custom500Html: null,
    reservedRoutes: {},
    isPage,
  })
  const server = createServer(handler)
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
  return server
}

async function get(server: Server, path: string) {
  const { port } = server.address() as AddressInfo
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`)
  return { status: response.status, body: await response.text() }
}

beforeAll(async () => {
  const path = resolve('node_modules/loopzero/dist/start-6NKZ2AQ5.js')
  start = (await import(/* @vite-ignore */ path)) as StartModule
  clientDir = mkdtempSync(join(tmpdir(), 'panel-client-'))
  writeFileSync(join(clientDir, 'index.html'), PANEL)
})

afterAll(() => {
  rmSync(clientDir, { recursive: true, force: true })
})

describe('the panel fallback of loopzero start', () => {
  it('answers 404 with the panel for an address that is no page', async () => {
    const server = await serve(start.pageMatcherFor(resolve('src/app')))
    try {
      for (const path of [
        '/settings',
        '/nonexistent',
        '/tasks',
        '/setup/unknown',
        '/tasks/1/more',
      ]) {
        expect(await get(server, path), path).toEqual({ status: 404, body: PANEL })
      }
    } finally {
      server.close()
    }
  })

  it('answers 200 for every page of the panel', async () => {
    const server = await serve(start.pageMatcherFor(resolve('src/app')))
    try {
      for (const path of [
        '/',
        '/setup',
        '/setup/',
        '/setup/people',
        '/requests?tab=open',
        '/tasks/42',
        '/code/abc',
        '/chat/x',
        '/plans/p1',
        '/repositories/getloopscale/loopfactory',
      ]) {
        expect(await get(server, path), path).toEqual({ status: 200, body: PANEL })
      }
    } finally {
      server.close()
    }
  })

  it('keeps 200 when the page tree is unknown', async () => {
    expect(start.pageMatcherFor(join(clientDir, 'no-app'))).toBeUndefined()
    const server = await serve(undefined)
    try {
      expect(await get(server, '/settings')).toEqual({ status: 200, body: PANEL })
    } finally {
      server.close()
    }
  })
})
