import { integrationBranch } from '../../shared/branches'
import type { GithubApp } from '../github/app'
import { parseSkillFrontmatter } from 'loopzero-sdk/skills'
import { parse } from 'yaml'
import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import {
  skillIdPrefix,
  skillRoots,
  type SkillBundle,
  type SourceSpec,
  type SkillSource,
} from '../../shared/skills'
import type { GithubApi } from '../github/pulls'

export const safePath = (path: string) =>
  path.length <= 240 &&
  path
    .split('/')
    .every(
      (part) =>
        /^[\w.-]+$/.test(part) && !['.', '..', '.git', '__proto__'].includes(part.toLowerCase()),
    )
const limit = 512 * 1024
const automatic =
  /(^|\/)(hooks?(\/|\.json$)|\.claude\/settings(\.local)?\.json$|\.codex\/config\.toml$|\.mcp\.json$|autorun[./]|startup[./])/i
const denied = 'This source includes automatic actions. Allow hooks explicitly before saving.'
type Files = Record<string, string>

export const validSkillName = (name: string) => /^[a-zA-Z0-9][\w-]{0,63}$/.test(name)

// The SDK may infer a name from the folder. Both harnesses need the same explicit manifest.
export function manifestName(raw: string, allowHooks: boolean) {
  const { name } = parseSkillFrontmatter(raw, '')
  if (!validSkillName(name)) throw new Error('Invalid skill name')
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!header) throw new Error('Invalid skill header')
  const metadata = parse(header[1], { maxAliasCount: 0 })
  if (
    metadata?.name !== name ||
    typeof metadata.description !== 'string' ||
    !metadata.description.trim()
  )
    throw new Error('SKILL.md requires an explicit name and description')
  if (
    !allowHooks &&
    (Object.keys(metadata).some((k) =>
      /^(hooks?|scripts?|commands?|autorun|startup|<<)$/i.test(k),
    ) ||
      /!\s*`|```[ \t]*!/.test(raw))
  )
    throw new Error(denied)
  return name
}

// Assign each file to the nearest manifest. A nested skill has its own limits.
function skillGroups(paths: string[]) {
  const groups = new Map<string, string[]>()
  for (const path of paths) if (/(^|\/)SKILL\.md$/.test(path)) groups.set(path, [])
  for (const path of paths) {
    let dir = path
    while (dir) {
      dir = dir.slice(0, dir.lastIndexOf('/') + 1)
      const group = groups.get(dir + 'SKILL.md')
      if (group) {
        group.push(path)
        break
      }
      dir = dir.slice(0, -1)
    }
  }
  return groups
}

type Entry = { path: string; mode: string; size: number }
export function executablePaths(entries: Entry[]) {
  return new Set(entries.filter((entry) => entry.mode === '100755').map((entry) => entry.path))
}
// Keep a marker for a refused manifest, without fetching its blobs or link targets.
export function checkoutGroups<T extends Entry>(entries: T[]) {
  const byPath = new Map(entries.map((e) => [e.path, e]))
  return [...skillGroups([...byPath.keys()])].map(([manifest, paths]) => {
    const group = paths.map((path) => byPath.get(path)!)
    const refused =
      group.length > 128 ||
      group.some((e) => !safePath(e.path) || !['100644', '100755'].includes(e.mode)) ||
      group.reduce((total, e) => total + e.size, 0) > limit
    return { manifest, entries: refused ? [] : group }
  })
}

/** Only selected skill directories are installed. Never load a remote plugin manifest as configuration. */
export function bundles(
  files: Files,
  source: string,
  commit: string | null,
  allowHooks = false,
  checkout = false,
  executables: ReadonlySet<string> = new Set(),
): SkillBundle[] {
  const paths = Object.keys(files)
  const groups = [...skillGroups(paths)]
  // A registered source is accepted atomically. Checkout skills are independent and
  // a refused one keeps its stable id so the owner can still turn it off.
  if (checkout)
    return groups.map(([path, members]) => {
      const tree = Object.fromEntries(members.map((p) => [p, files[p]]))
      try {
        const [skill] = bundles(tree, source, commit, false, false, executables)
        return { ...skill, checkout: true }
      } catch {
        return {
          id: skillIdPrefix(source) + path,
          name: path.split('/').at(-2) ?? path,
          source,
          commit,
          checkout: true,
          refused: true,
          files: {},
        }
      }
    })
  if (
    paths.length > 128 ||
    paths.some((path) => !safePath(path)) ||
    Object.values(files).some((text) => text.includes('\0')) ||
    Buffer.byteLength(JSON.stringify(files)) > limit
  )
    throw new Error('Invalid or oversized skill files')
  if (!allowHooks) {
    for (const path of paths) {
      if (automatic.test(path)) throw new Error(denied)
      if (/(^|\/)package\.json$/.test(path)) {
        const scripts = JSON.parse(files[path]).scripts ?? {}
        if (
          Object.keys(scripts).some((key) =>
            /^(preinstall|install|postinstall|prepare|preprepare|postprepare|prepublish)$/.test(
              key,
            ),
          )
        )
          throw new Error(denied)
      }
      if (/(^|\/)(\.claude-plugin\/)?plugin\.json$/.test(path)) {
        const manifest = JSON.parse(files[path])
        if (manifest.hooks || manifest.scripts || manifest.mcpServers) throw new Error(denied)
      }
    }
  }
  const plugin = files['.claude-plugin/plugin.json']
  const declared = plugin && JSON.parse(plugin).hooks
  const hooks =
    files['hooks/hooks.json'] ??
    (declared
      ? typeof declared === 'string'
        ? files[declared.replace(/^\.\//, '')]
        : JSON.stringify(declared)
      : undefined)
  if (declared && !hooks) throw new Error('Missing hooks file')
  if (hooks) JSON.parse(hooks)
  const hookPaths = hooks ? paths.filter((p) => /^(hooks|scripts)\//.test(p)) : []
  const hookExecutables = hookPaths.filter((p) => executables.has(p)).sort()
  return groups.map(([path, members]) => {
    const dir = path.slice(0, -'SKILL.md'.length)
    const name = manifestName(files[path], allowHooks)
    const contents = Object.fromEntries(members.map((p) => [p.slice(dir.length), files[p]]))
    return {
      name,
      source,
      commit,
      id: skillIdPrefix(source) + path,
      files: contents,
      executables: members
        .filter((p) => executables.has(p))
        .map((p) => p.slice(dir.length))
        .sort(),
      hookExecutables,
      checkout,
      hooks,
      hookFiles: hooks ? Object.fromEntries(hookPaths.map((p) => [p, files[p]])) : undefined,
    }
  })
}

export type SkillAccess = {
  api: Pick<GithubApi, 'commitOf' | 'filePaths' | 'readFile'>
  github: Pick<GithubApp, 'installationToken'>
}
type Project = { name: string; baseBranch: string | null }
export async function projectSkills({ github, api }: SkillAccess, repo: Project) {
  const { token } = await github.installationToken(repo.name)
  const source = await readSource(
    api,
    token,
    { repository: repo.name, ref: integrationBranch(repo), path: '', allowHooks: false },
    true,
  )
  return source.skills
}

export async function readSource(
  api: Pick<GithubApi, 'filePaths' | 'commitOf' | 'readFile'>,
  token: string,
  spec: SourceSpec,
  checkout = false,
): Promise<SkillSource> {
  const { repository, ref, path, allowHooks } = spec
  const commit = await api.commitOf(repository, token, ref)
  const prefix = path ? path + '/' : ''
  const wanted = (p: string) =>
    checkout ? skillRoots.some((root) => p.startsWith(root + '/')) : p.startsWith(prefix)
  const metadata = new Map<string, Entry>()
  const executables = new Set<string>()
  let bytes = 0
  const paths = (
    await api.filePaths(repository, token, commit, (p, mode, size) => {
      if (!wanted(p)) return
      if (mode === '100755') executables.add(p.slice(prefix.length))
      if (checkout) {
        metadata.set(p, { path: p, mode, size })
        return
      }
      bytes += size
      if (!['100644', '100755'].includes(mode) || bytes > limit)
        throw new Error('Unsupported skill tree entry or size')
    })
  ).filter(wanted)
  const files: Files = Object.create(null)
  const read = async (p: string) => {
    if (!safePath(p)) throw new Error('Invalid skill path')
    const text = await api.readFile(repository, token, p, commit)
    if (text === undefined) throw new Error('Missing pinned skill file')
    files[p.slice(prefix.length)] = text
  }
  if (checkout) {
    for (const path of paths)
      if (!metadata.has(path)) metadata.set(path, { path, mode: '100644', size: 0 })
    for (const { manifest, entries } of checkoutGroups([...metadata.values()])) {
      if (!entries.length) files[manifest] = '\0'
      for (const entry of entries) await read(entry.path)
    }
  } else {
    if (paths.length > 128) throw new Error('Too many skill files')
    for (const path of paths) await read(path)
  }
  const skills = bundles(
    files,
    checkout ? 'checkout:' + repository.toLowerCase() : repository.toLowerCase() + ':' + path,
    commit,
    allowHooks,
    checkout,
    executables,
  )
  if (!checkout && !skills.length) throw new Error('No SKILL.md found at this path')
  return { ...spec, commit, skills }
}

// Read committed blobs, never symlink targets or uncommitted files from a previous agent.
const scan = `
const git=(...args)=>require('node:child_process').execFileSync('git',args,{encoding:'utf8',maxBuffer:32*1024*1024})
const sha=git('rev-parse','HEAD').trim()
const entries=git('ls-tree','-rlz',sha,'--',...${JSON.stringify(skillRoots)}).split('\\0').filter(Boolean).map(entry=>{
 const tab=entry.indexOf('\\t')
 const [mode,type,sha,size]=entry.slice(0,tab).split(/\\s+/)
 return {mode,sha,size:Number(size),path:entry.slice(tab+1)}
})
if(entries.length)console.log(JSON.stringify({sha,entries}))`

export async function checkoutSkills(backend: SandboxBackend, cwd: string, repository: string) {
  const execute = async (script: string) => {
    const result = await backend.execute(
      `cd ${shellEscapePosix(cwd)} && node -e ${shellEscapePosix(script)}`,
    )
    if (result.exitCode !== 0) throw new Error('Cannot inspect checkout skills')
    return result.stdout
  }
  const listing = await execute(scan)
  if (!listing.trim()) return []
  const { sha, entries }: { sha: string; entries: (Entry & { sha: string })[] } =
    JSON.parse(listing)
  const files: Files = Object.create(null)
  for (const group of checkoutGroups(entries)) {
    if (!group.entries.length) {
      files[group.manifest] = '\0'
      continue
    }
    const ids = group.entries.map((e) => e.sha)
    if (ids.some((id) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)))
      throw new Error('Invalid skill blob')
    const blobs = JSON.parse(
      await execute(`
const read=id=>require('node:child_process').execFileSync('git',['cat-file','blob',id],{encoding:'utf8',maxBuffer:${limit}})
console.log(JSON.stringify(${JSON.stringify(ids)}.map(read)))`),
    )
    if (
      !Array.isArray(blobs) ||
      blobs.length !== ids.length ||
      blobs.some((b) => typeof b !== 'string')
    )
      throw new Error('Incomplete skill blobs')
    group.entries.forEach((entry, i) => {
      files[entry.path] = blobs[i]
    })
  }
  return bundles(
    files,
    'checkout:' + repository.toLowerCase(),
    sha,
    false,
    true,
    executablePaths(entries),
  )
}
