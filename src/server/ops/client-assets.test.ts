import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { build } from 'vite'
import { afterEach, expect, it, vi } from 'vitest'

import { activateClient, BUILD_DIR, pruneClientAssets, publishBuild } from './client-assets'
import { restartLocal } from './prune-client-assets'

const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts
const old = ['index-old.js', 'index-old.css', 'page-old.js']
let root: string

afterEach(() => {
  vi.unstubAllEnvs()
  if (root) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  root = mkdtempSync(join(tmpdir(), 'panel-'))
  const live = join(root, BUILD_DIR, 'client')
  mkdirSync(join(live, 'assets'), { recursive: true })
  writeFileSync(join(live, 'index.html'), 'old page')
  for (const file of old) writeFileSync(join(live, 'assets', file), file)
  writeFileSync(join(root, 'index.html'), '<script type="module" src="/main.js"></script>')
  writeFileSync(
    join(root, 'main.js'),
    "import './style.css'; window.load = () => import('./page.js')",
  )
  writeFileSync(join(root, 'style.css'), 'body { color: red }')
  writeFileSync(join(root, 'page.js'), 'export default 42')
  vi.stubEnv('FACTORY_STAGE_BUILD', '1')
  return live
}

function checkOldAssets(live: string) {
  for (const file of old) expect(readFileSync(join(live, 'assets', file), 'utf8')).toBe(file)
}

function buildClient() {
  return build({
    root,
    configFile: resolve('vite.config.ts'),
    logLevel: 'silent',
    build: { outDir: 'node_modules/.loopzero/client', emptyOutDir: true },
    plugins: [
      {
        name: 'check-live-client',
        writeBundle() {
          checkOldAssets(join(root, BUILD_DIR, 'client'))
        },
      },
    ],
  })
}

it('keeps the running release readable through cleanup, build and publication until restart', async () => {
  const live = fixture()
  expect(scripts.build).toContain('FACTORY_STAGE_BUILD=1 loopzero build')
  const { default: config } = await import('../../../loopzero.config')
  expect(config.distDir).toBe('node_modules/.loopzero/next')
  const next = join(root, config.distDir ?? BUILD_DIR)
  rmSync(next, { recursive: true, force: true })
  mkdirSync(next)
  writeFileSync(join(next, 'manifest.json'), 'new routes')
  await buildClient()
  expect(readFileSync(join(live, 'index.html'), 'utf8')).toBe('old page')
  const assets = readdirSync(join(next, 'client/assets'))
  expect(assets).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^page-.*\.js$/),
      expect.stringMatching(/\.css$/),
    ]),
  )
  publishBuild(root)
  checkOldAssets(live)
  expect(readFileSync(join(root, BUILD_DIR, 'manifest.json'), 'utf8')).toBe('new routes')
  expect(readFileSync(join(live, 'index.html'), 'utf8')).toContain('/assets/index-')
  await buildClient()
  publishBuild(root)
  checkOldAssets(live)
  expect(() => pruneClientAssets(root)).toThrow(/pending/)
  checkOldAssets(live)
  activateClient(root)
  pruneClientAssets(root)
  expect(readdirSync(join(live, 'assets')).sort()).toEqual(assets.sort())
})

it('leaves the live client untouched when the build fails', async () => {
  const live = fixture()
  rmSync(join(root, 'page.js'))
  await expect(buildClient()).rejects.toThrow()
  checkOldAssets(live)
  expect(readFileSync(join(live, 'index.html'), 'utf8')).toBe('old page')
})

it('retains assets when the inventory is missing, empty or inconsistent', () => {
  const live = fixture()
  expect(() => pruneClientAssets(root)).toThrow()
  for (const data of ['[]', '["absent.js"]', 'invalid']) {
    writeFileSync(join(root, BUILD_DIR, 'client-assets.json'), data)
    expect(() => pruneClientAssets(root)).toThrow()
  }
  checkOldAssets(live)
})

it('switches the service worker and other fixed URLs only when the panel starts', async () => {
  const live = fixture()
  const fixed = ['sw.js', 'theme.css', 'assets/fixed.js', 'assets/fixed.css']
  mkdirSync(join(root, 'public/assets'), { recursive: true })
  for (const name of fixed) {
    writeFileSync(join(live, name), 'old ' + name)
    writeFileSync(join(root, 'public', name), 'new ' + name)
  }
  await buildClient()
  publishBuild(root)
  for (const name of fixed) expect(readFileSync(join(live, name), 'utf8')).toBe('old ' + name)
  // Exercise the real config entry point. Worker instances also run loopzero start.
  const argv = process.argv
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root)
  try {
    process.argv = ['node', 'loopzero', 'start']
    vi.stubEnv('FACTORY_STAGE_BUILD', undefined)
    vi.stubEnv('FACTORY_WORKER_ONLY', '1')
    vi.resetModules()
    await import('../../../loopzero.config')
    for (const name of fixed) expect(readFileSync(join(live, name), 'utf8')).toBe('old ' + name)
    vi.stubEnv('FACTORY_WORKER_ONLY', '0')
    vi.resetModules()
    await import('../../../loopzero.config')
  } finally {
    process.argv = argv
    cwd.mockRestore()
  }
  for (const name of fixed) expect(readFileSync(join(live, name), 'utf8')).toBe('new ' + name)
  checkOldAssets(live)
  pruneClientAssets(root)
  for (const name of fixed) expect(readFileSync(join(live, name), 'utf8')).toBe('new ' + name)
})

it.each([{ error: 'connection refused' }, { commit: 'b'.repeat(40) }, { commit: null }])(
  'keeps old assets when systemctl succeeds but startup fails (%j)',
  async (answer) => {
    const live = fixture()
    await buildClient()
    publishBuild(root)
    const restart = vi.fn(() => activateClient(root))
    const served = vi.fn(async () => answer)
    await expect(
      restartLocal({ root, restart, served, commit: 'a'.repeat(40), waitMs: 0 }),
    ).rejects.toThrow(/startup/)
    expect(restart).toHaveBeenCalledOnce()
    expect(served).toHaveBeenCalledOnce()
    checkOldAssets(live)
  },
)

it('prunes locally only once the replacement answers with the built commit', async () => {
  const live = fixture()
  await buildClient()
  publishBuild(root)
  const commit = 'a'.repeat(40)
  const served = vi.fn(async () => {
    checkOldAssets(live)
    return { commit }
  })
  await restartLocal({ root, restart: () => activateClient(root), served, commit, waitMs: 0 })
  expect(served).toHaveBeenCalledOnce()
  expect(readdirSync(join(live, 'assets'))).not.toContain(old[0])
  expect(scripts['deploy:local']).toContain('tsx src/server/ops/prune-client-assets.ts --local')
})

it.each([
  ['PORT=3100\nFACTORY_SELF_DEPLOY_HEALTH_URL=http://127.0.0.1:3100', 'http://127.0.0.1:3100'],
  ['PORT=3101', 'http://127.0.0.1:3101'],
  ['PORT=3102\nFACTORY_SELF_DEPLOY_HEALTH_URL=https://panel.example', 'https://panel.example'],
])('checks local startup against the service configuration %s', async (settings, endpoint) => {
  const live = fixture()
  vi.stubEnv('PORT', '9999')
  vi.stubEnv(
    'FACTORY_SELF_DEPLOY_HEALTH_URL',
    settings.includes('HEALTH_URL') ? 'http://localhost:9999' : undefined,
  )
  writeFileSync(join(root, '.env.local'), settings)
  await buildClient()
  publishBuild(root)
  const commit = 'a'.repeat(40)
  const served = vi.fn(async (url: string) => ({ commit: url === endpoint ? commit : null }))
  await restartLocal({ root, restart: () => activateClient(root), served, commit, waitMs: 0 })
  expect(served).toHaveBeenCalledWith(endpoint)
  expect(readdirSync(join(live, 'assets'))).not.toContain(old[0])
})
