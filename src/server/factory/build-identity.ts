import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { BUILD_DIR } from '../ops/client-assets'

/** The commit checked out in `cwd`, or null without git or outside a checkout. */
export function headCommit(cwd = process.cwd()): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^[0-9a-f]{40}$/.test(out) ? out : null
  } catch {
    return null
  }
}

/**
 * Writes the commit the build was made from into `node_modules/.loopzero/build.json`, after `loopzero build` (`pnpm build` runs
 * `src/server/ops/record-build.ts`), so `/api/health` says which commit the running build serves (#1143). It is read
 * from the checkout at build time, never at start: a checkout moved after the build would name source the process
 * does not run. Without git it writes no commit, and the health answer says `null`, which matches no tag.
 */
export function writeBuildIdentity(cwd = process.cwd(), commit = headCommit(cwd)): string | null {
  mkdirSync(join(cwd, BUILD_DIR), { recursive: true })
  writeFileSync(join(cwd, BUILD_DIR, 'build.json'), JSON.stringify({ commit }) + '\n')
  return commit
}

/**
 * The commit the running build was made from, as `writeBuildIdentity` wrote it next to the build
 * (`node_modules/.loopzero/build.json`) when `pnpm build` ran (#1143). `null` when the file is missing or names no full
 * commit: an unknown build is never taken for any tag's.
 */
export function readBuildCommit(
  read: () => string = () => readFileSync(join(process.cwd(), BUILD_DIR, 'build.json'), 'utf8'),
): string | null {
  try {
    const { commit } = JSON.parse(read()) as { commit?: unknown }
    return typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) ? commit : null
  } catch {
    return null
  }
}

let known: string | null | undefined

/** The build's commit, read once: the file changes only with a new build, which comes with a restart. */
export function buildCommit(): string | null {
  if (known === undefined) known = readBuildCommit()
  return known
}
