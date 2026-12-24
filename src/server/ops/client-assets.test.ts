import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { build } from 'vite'
import { afterEach, expect, it, vi } from 'vitest'

import { pruneClientAssets, publishBuild } from './client-assets'

const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts
const old = ['index-old.js', 'index-old.css', 'page-old.js']
let root: string

afterEach(() => {
  vi.unstubAllEnvs()
  if (root) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  root = mkdtempSync(join(tmpdir(), 'panel-'))
  const live = join(root, '.loopzero/client')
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
    build: { outDir: '.loopzero/client', emptyOutDir: true },
    plugins: [
      {
        name: 'check-live-client',
        writeBundle() {
          checkOldAssets(join(root, '.loopzero/client'))
        },
      },
    ],
  })
}

it('keeps the running release readable through cleanup, build and publication until restart', async () => {
  const live = fixture()
  expect(scripts.build).toContain('FACTORY_STAGE_BUILD=1 loopzero build')
  const { default: config } = await import('../../../loopzero.config')
  expect(config.distDir).toBe('.loopzero/next')
  const next = join(root, config.distDir ?? '.loopzero')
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
  expect(readFileSync(join(root, '.loopzero/manifest.json'), 'utf8')).toBe('new routes')
  expect(readFileSync(join(live, 'index.html'), 'utf8')).toContain('/assets/index-')
  await buildClient()
  publishBuild(root)
  checkOldAssets(live)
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
    writeFileSync(join(root, '.loopzero/client-assets.json'), data)
    expect(() => pruneClientAssets(root)).toThrow()
  }
  checkOldAssets(live)
})

it('runs local cleanup only after the server restart succeeds', () => {
  expect(scripts['deploy:local']).toContain(
    'systemctl --user restart aifactory.service && pnpm assets:prune',
  )
})
