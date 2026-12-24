import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, symlink, copyFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { it, expect } from 'vitest'
import { redirectPlans } from '../middleware/plans-redirect'

it('redirects legacy plan pages without intercepting the API', () => {
  const get = (path: string) => redirectPlans(new Request('http://localhost' + path))
  expect(get('/plans')?.status).toBe(302)
  expect(get('/plans')?.headers.get('location')).toBe('/requests')
  expect(get('/plans/3/')?.headers.get('location')).toBe('/requests?plan=3')
  expect(get('/api/panel/plans')).toBeUndefined()
})

it('redirects before the production SPA fallback in the installed LoopZero dispatcher', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plans-redirect-'))
  try {
    await mkdir(join(root, 'server/middleware'), { recursive: true })
    await mkdir(join(root, '.loopzero/client'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await writeFile(
      join(root, '.loopzero/client/index.html'),
      '<html><body><div id="root"></div></body></html>',
    )
    await symlink(resolve('node_modules'), join(root, 'node_modules'), 'dir')
    await copyFile(
      'src/server/middleware/plans-redirect.ts',
      join(root, 'server/middleware/plans-redirect.ts'),
    )
    const listener = createServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const address = listener.address()
    listener.close()
    await once(listener, 'close')
    if (!address || typeof address === 'string') throw Error('Missing local port')
    const child = spawn(
      process.execPath,
      [resolve('node_modules/loopzero/dist/cli/index.js'), 'start', '--port', String(address.port)],
      {
        cwd: root,
        env: { PATH: process.env.PATH, HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const exit = once(child, 'exit')
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15000)
    try {
      let output = ''
      child.stderr.on('data', (data) => {
        output += String(data)
      })
      for await (const chunk of child.stdout) {
        output += String(chunk)
        if (output.includes('LoopZero production server')) break
      }
      expect(output).toContain('LoopZero production server')
      const get = (path: string) =>
        fetch('http://127.0.0.1:' + address.port + path, { redirect: 'manual' })
      for (const [from, to] of [
        ['/plans', '/requests'],
        ['/plans/3', '/requests?plan=3'],
      ]) {
        const response = await get(from)
        expect(response.status).toBe(302)
        expect(response.headers.get('location')).toBe(to)
      }
      expect((await get('/requests')).status).toBe(200)
    } finally {
      child.kill()
      await exit
      clearTimeout(timeout)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 20000)
