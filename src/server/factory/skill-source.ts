import JSON5 from 'json5'
import { parseSkillFrontmatter } from 'loopzero-sdk/skills'
import { parse } from 'yaml'
import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'

import { SKILL_ROLES, type SkillInfo, type SkillSource } from '../../shared/panel'
import { SKILL_FOLDERS as CHECKOUT_ROOTS } from '../evals/cases'

export { CHECKOUT_ROOTS }
export type SkillBundle = SkillInfo & { files: Record<string, string> }
// Only the GitHub owner and repository are case-insensitive. Git paths retain their spelling.
export function skillIdentity(value: string) {
  return value.replace(/^(?:(?:checkout|registered):)?[^/:]+\/[^/:]+/, (repo) => repo.toLowerCase())
}

export const safePath = (path: string) =>
  path.length <= 300 &&
  path
    .split('/')
    .every(
      (part) => /^[a-zA-Z0-9._-]+$/.test(part) && part !== '.' && part !== '..' && part !== '.git',
    )
export const regularSkillBlob = (type: string, mode: string, path: string) =>
  type === 'blob' && (mode === '100644' || mode === '100755') && safePath(path)

// Keep the path so the nearest manifest owns the failure. NUL is never valid skill text.
export const INVALID_CHECKOUT_FILE = '\0'
export const MAX_FILES = 256
export const MAX_BYTES = 1024 * 1024

// Claude Code runs inline substitutions and executable fences when a skill is invoked.
export function hasShellSubstitution(content: string) {
  return content.includes('!`') || content.includes('```!')
}

function automatic(path: string, content: string, files: Record<string, string>) {
  if (/(^|\/)(hooks?)(\/|\.)|(^|\/)(settings(\.local)?\.json|\.envrc)$/i.test(path)) return true
  const file = path.slice(path.lastIndexOf('/') + 1)
  if (file === '.pnpmfile.cjs' || file === '.pnpmfile.mjs') return true
  if (file === '.npmrc')
    return /^\s*["']?(?:(?:global-)?pnpmfile|node-options|script-shell|onload-script)["']?(?:\[\])?\s*=/im.test(
      content,
    )
  if (file === '.yarnrc') return /^\s*["']?yarn-path["']?\s+/im.test(content)
  if (file === '.yarnrc.yml') {
    const config = parse(content, { merge: true })
    return !!(config?.scriptShell || config?.yarnPath || config?.plugins?.length)
  }
  if (file === 'pnpm-workspace.yaml') {
    const config = parse(content, { merge: true })
    return !!(
      config?.nodeOptions ||
      config?.scriptShell ||
      config?.pnpmfile ||
      config?.globalPnpmfile ||
      Object.keys(config?.configDependencies ?? {}).length
    )
  }
  if (path.endsWith('plugin.json')) {
    const plugin = JSON.parse(content)
    return !!(plugin.hooks || plugin.scripts)
  }
  if (path.endsWith('/SKILL.md') || path === 'SKILL.md') {
    if (hasShellSubstitution(content)) return true
    // Match the SDK's whole-line fences. A YAML key can itself start with three dashes.
    const lines = content.split('\n')
    const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---')
    return end > 0 && !!parse(lines.slice(1, end).join('\n'), { merge: true })?.hooks
  }
  if (file === 'package.json' || file === 'package.json5' || file === 'package.yaml') {
    const { scripts = {}, gypfile } =
      file === 'package.yaml'
        ? parse(content, { merge: true })
        : file === 'package.json5'
          ? JSON5.parse(content)
          : JSON.parse(content)
    // npm supplies an install command for native modules even without an explicit script.
    if (gypfile !== false && Object.hasOwn(files, path.slice(0, -file.length) + 'binding.gyp'))
      return true
    return Object.keys(scripts).some(
      (key) =>
        key === 'pnpm:devPreinstall' ||
        /^(prepublishOnly|(pre|post)?(dependencies|install|prepare|publish|pack|version)|(pre|post)(start|stop|restart|test))$/.test(
          key,
        ) ||
        (/^(pre|post).+/.test(key) && Object.hasOwn(scripts, key.replace(/^(pre|post)/, ''))),
    )
  }
  return false
}

/** Only regular, bounded text files reach this adapter. Validate in-memory Git blobs with the same parser used by SDK folder discovery. */
export async function discoverBundles(
  files: Record<string, string>,
  source: string,
  commit: string,
  origin: 'checkout' | 'registered',
  allowHooks = false,
): Promise<SkillBundle[]> {
  source = skillIdentity(source)
  const entries = Object.entries(files)
  if (!entries.length) return []
  if (
    entries.length > MAX_FILES ||
    entries.reduce((n, [, v]) => n + Buffer.byteLength(v), 0) > MAX_BYTES
  )
    throw new Error('Skill source exceeds the file or byte limit')
  if (origin === 'registered') {
    for (const [path, content] of entries) {
      if (!safePath(path) || content.includes('\0')) throw new Error('Invalid skill file')
      if (/(^|\/)SKILL\.md$/i.test(path) && !path.endsWith('SKILL.md'))
        throw new Error('Skill manifest must be named SKILL.md')
      if (!allowHooks && automatic(path, content, files))
        throw new Error('This source requires permission to run hooks')
    }
  }
  // Each file belongs to its nearest manifest, even when the source itself is a skill.
  const roots = [
    ...new Set(
      entries
        .filter(([path]) => /(^|\/)SKILL\.md$/i.test(path))
        .map(([path]) => path.slice(0, -'SKILL.md'.length)),
    ),
  ].sort((a, b) => b.length - a.length)
  const owned = new Map(roots.map((root) => [root, new Map<string, string>()]))
  for (const [path, text] of entries) {
    const root = roots.find((prefix) => path.startsWith(prefix))
    if (root !== undefined) owned.get(root)!.set(path.slice(root.length), text)
  }
  return roots.map((prefix) => {
    const contents = Object.fromEntries(owned.get(prefix)!)
    const folder = prefix.split('/').at(-2) ?? 'single'
    let name = folder
    let invalid = false
    let blocked = false
    try {
      if (!Object.hasOwn(contents, 'SKILL.md')) throw new Error('Missing SKILL.md')
      const parsed = parseSkillFrontmatter(contents['SKILL.md'], folder)
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(parsed.name))
        throw new Error('Invalid skill name')
      name = parsed.name
      if (origin === 'checkout') {
        for (const [file, text] of Object.entries(contents)) {
          if (
            !safePath(prefix + file) ||
            text.includes('\0') ||
            (file.toLowerCase() === 'skill.md' && file !== 'SKILL.md')
          )
            throw new Error('Invalid checkout skill file')
          if (automatic(prefix + file, text, files)) blocked = true
        }
      }
    } catch (error) {
      if (origin === 'registered') throw error
      // Preserve its identity for the panel, but never install an unreadable procedure.
      invalid = true
      blocked = true
      name = folder
    }
    return {
      // A colon cannot occur in a validated path. Keep overlapping registrations distinct across re-pins.
      id: origin + ':' + source + (origin === 'registered' ? ':' : '/') + prefix,
      origin,
      name,
      source,
      commit,
      roles: [...SKILL_ROLES],
      ...(invalid ? { invalid: true } : {}),
      ...(blocked ? { blocked: true } : {}),
      files: blocked ? {} : contents,
    }
  })
}

/** Read committed blobs only. A checkout must never supply a host path or a shell fragment. */
export async function checkoutSkills(
  backend: SandboxBackend,
  cwd: string,
  repository: string,
): Promise<SkillBundle[]> {
  const git = 'git -C ' + shellEscapePosix(cwd)
  const listed = await backend.execute(git + ' ls-tree -rlz HEAD -- ' + CHECKOUT_ROOTS.join(' '))
  if (listed.exitCode !== 0) throw new Error('Cannot read checkout skills')
  if (!listed.stdout) return []
  const head = await backend.execute(git + ' rev-parse HEAD')
  const sha = head.stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Cannot identify checkout skills')
  const files = await readSkillTree(listed.stdout, async (id) => {
    const blob = await backend.execute(git + ' cat-file blob ' + id + ' | base64 -w0')
    if (blob.exitCode !== 0) throw new Error('Cannot read checkout skill file')
    return Buffer.from(blob.stdout, 'base64')
  })
  return checkoutBundles(files, repository, sha)
}

export async function checkoutBundles(
  files: Record<string, string>,
  repository: string,
  sha: string,
) {
  return (
    await Promise.all(
      CHECKOUT_ROOTS.map((root) =>
        discoverBundles(
          Object.fromEntries(
            Object.entries(files)
              .filter(([path]) => path.startsWith(root + '/'))
              .map(([path, text]) => [path.slice(root.length + 1), text]),
          ),
          repository + '/' + root,
          sha,
          'checkout',
        ),
      ),
    )
  ).flat()
}

/** Read the bounded tree returned by git ls-tree -rlz in the sandbox. */
async function readSkillTree(listing: string, readBlob: (id: string) => Promise<Buffer>) {
  const files: Record<string, string> = {}
  let bytes = 0
  if (!listing.endsWith('\0')) throw new Error('Incomplete checkout skill tree')
  for (const line of listing.slice(0, -1).split('\0')) {
    const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40}) +(\d+|-)\t(.+)$/s.exec(line)
    if (!match || Object.keys(files).length >= MAX_FILES)
      throw new Error('Invalid checkout skill tree')
    const [, mode, type, id, size, path] = match
    if (!regularSkillBlob(type, mode, path)) {
      files[path] = INVALID_CHECKOUT_FILE
      continue
    }
    if (size === '-' || (bytes += Number(size)) > MAX_BYTES)
      throw new Error('Invalid checkout skill tree')
    const content = await readBlob(id)
    if (content.length !== Number(size)) throw new Error('Incomplete skill file')
    files[path] = content.toString()
  }
  return files
}

/** The setting and the candidate measured by evals must use identical IDs and relative paths. */
export function registeredBundles(
  source: SkillSource,
  commit: string,
  tree: Record<string, string>,
) {
  const files = Object.fromEntries(
    Object.entries(tree).map(([key, text]) => [
      source.path ? key.slice(source.path.length + 1) : key,
      text,
    ]),
  )
  return discoverBundles(
    files,
    source.repository + '/' + source.path,
    commit,
    'registered',
    source.allowHooks,
  )
}
