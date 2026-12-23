import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { it, expect } from 'vitest'

it('redirects legacy plan documents before the SPA fallback', async () => {
  const path = resolve('node_modules/loopzero/dist/legacy-plans.js')
  const { redirectPlans } = (await import(/* @vite-ignore */ path)) as {
    redirectPlans: (req: IncomingMessage, res: ServerResponse) => boolean
  }
  const server = createServer((req, res) => {
    if (!redirectPlans(req, res)) res.end('SPA')
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    const get = (url: string, method = 'GET') =>
      fetch('http://127.0.0.1:' + address.port + url, { redirect: 'manual', method })
    for (const [from, to] of [
      ['/plans', '/requests'],
      ['/plans/12?x=1', '/requests?plan=12'],
    ]) {
      const response = await get(from)
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(to)
    }
    expect((await get('/plans/', 'HEAD')).status).toBe(302)
    expect((await get('/plans', 'POST')).status).toBe(200)
    expect((await get('/plans-other')).status).toBe(200)
  } finally {
    server.close()
  }
})
