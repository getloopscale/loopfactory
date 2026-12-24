import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

import { z } from 'zod'

const inventory = 'client-assets.json'
const files = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))

// LoopZero caches index.html at startup but reads assets from disk for every request.
// Rename individual files on the same filesystem so even a shared chunk is never truncated.
export function publishBuild(root = process.cwd()) {
  const live = join(root, '.loopzero')
  const next = join(live, 'next')
  const index = join('client', 'index.html')
  const assets = files(join(next, 'client', 'assets'))
  const output = files(next)
  if (!output.includes(index) || !assets.length) throw new Error('Incomplete panel build')
  writeFileSync(join(next, inventory), JSON.stringify(assets))
  for (const file of [...output.filter((file) => file !== index), index, inventory]) {
    const destination = join(live, file)
    mkdirSync(dirname(destination), { recursive: true })
    renameSync(join(next, file), destination)
  }
}

// Called only after restart. Keep the full bundle, including lazy chunks absent from index.html.
export function pruneClientAssets(root = process.cwd()) {
  const live = join(root, '.loopzero')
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
