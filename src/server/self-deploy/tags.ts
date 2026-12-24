import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export const SELF_DEPLOY_WINDOW = 10
export type Version = { tag: string; commit: string }
const VERSION = /^refs\/tags\/(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(\^\{\})?$/

export function versionWindow(output: string): Version[] {
  const tags = new Map<string, string>()
  const peeled = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue
    const [sha, ref] = line.split('\t')
    if (!ref || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid git ls-remote response')
    const match = VERSION.exec(ref)
    if (match) (match[2] ? peeled : tags).set(match[1], sha)
  }
  for (const tag of peeled.keys()) if (!tags.has(tag)) throw new Error(`Missing tag ${tag}`)
  return [...tags.keys()]
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .slice(0, SELF_DEPLOY_WINDOW)
    .map((tag) => ({ tag, commit: peeled.get(tag) ?? tags.get(tag)! }))
}

export async function readTags(remote: string) {
  const { stdout } = await promisify(execFile)(
    'git',
    ['ls-remote', '--tags', '--', remote, 'refs/tags/v*'],
    {
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    },
  )
  return versionWindow(stdout)
}
