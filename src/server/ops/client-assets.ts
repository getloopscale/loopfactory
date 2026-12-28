import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

import { z } from 'zod'

/**
 * Where `loopzero start` reads the build from. It is LoopZero's default build directory, which that command and the
 * Node adapter's client bundle use even when `distDir` names another.
 */
export const BUILD_DIR = 'node_modules/.loopzero'

/** Where `pnpm build` writes a release until it is complete, on the same filesystem as the live one. */
export const STAGE_DIR = `${BUILD_DIR}/next`

const inventory = 'client-assets.json'
const files = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))

// LoopZero caches index.html at startup but reads assets from disk for every request.
// Rename individual files on the same filesystem so even a shared chunk is never truncated.
export function publishBuild(root = process.cwd()) {
  const live = join(root, BUILD_DIR)
  const next = join(root, STAGE_DIR)
  const index = join('client', 'index.html')
  const assets = files(join(next, 'client', 'assets'))
  const output = files(next)
  if (!output.includes(index) || !assets.length) throw new Error('Incomplete panel build')
  writeFileSync(join(next, inventory), JSON.stringify(assets))
  for (const file of [...output.filter((file) => file !== index), index, inventory]) {
    const destination = join(live, file)
    // A URL such as /sw.js can name different bytes in the two releases.
    if (file.startsWith('client' + sep) && file !== index && existsSync(destination)) continue
    mkdirSync(dirname(destination), { recursive: true })
    renameSync(join(next, file), destination)
  }
  const pending = join(live, 'pending-client')
  rmSync(pending, { recursive: true, force: true })
  renameSync(join(next, 'client'), pending)
}

// The main server loads its config before reading the new index. A worker may start
// while the old server still serves the panel, so only the main server switches URLs.
export function activateClient(root = process.cwd()) {
  const pending = join(root, BUILD_DIR, 'pending-client')
  if (!existsSync(pending)) return
  for (const file of files(pending)) {
    renameSync(join(pending, file), join(root, BUILD_DIR, 'client', file))
  }
  rmSync(pending, { recursive: true })
}

// Called only after restart. Keep the full bundle, including lazy chunks absent from index.html.
export function pruneClientAssets(root = process.cwd()) {
  const live = join(root, BUILD_DIR)
  if (existsSync(join(live, 'pending-client'))) throw new Error('Panel activation still pending')
  const dir = join(live, 'client', 'assets')
  const names = z
    .array(z.string().min(1))
    .min(1)
    .parse(JSON.parse(readFileSync(join(live, inventory), 'utf8')))
  const current = new Set(names)
  const existing = new Set(files(dir))
  if (names.some((name) => !existing.has(name))) throw new Error('Incomplete panel assets')
  for (const file of existing) {
    if (!current.has(file)) rmSync(join(dir, file))
  }
}
