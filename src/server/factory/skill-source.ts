import { parseSkillFrontmatter } from 'loopzero-sdk/skills'
import { parse } from 'yaml'
import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import {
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

/** Only selected skill directories are installed. Never load a remote plugin manifest as configuration. */
export function bundles(
  files: Files,
  source: string,
  commit: string,
  allowHooks = false,
  checkout = false,
): SkillBundle[] {
  const paths = Object.keys(files)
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
  const manifests = paths.filter((path) => /(^|\/)SKILL\.md$/.test(path))
  return manifests.map((path) => {
    const dir = path.slice(0, -'SKILL.md'.length)
    const raw = files[path]
    const { name } = parseSkillFrontmatter(raw, dir.split('/').at(-2) ?? '')
    if (!/^[a-zA-Z0-9][\w-]{0,63}$/.test(name)) throw new Error('Invalid skill name')
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
    if (!header) throw new Error('Invalid skill header')
    const metadata = parse(header[1], { maxAliasCount: 0 })
    if (
      !allowHooks &&
      (Object.keys(metadata).some((k) =>
        /^(hooks?|scripts?|commands?|autorun|startup|<<)$/i.test(k),
      ) ||
        /!\s*`/.test(raw))
    )
      throw new Error(denied)
    const contents = Object.fromEntries(
      paths
        .filter(
          (p) =>
            p.startsWith(dir) &&
            !manifests.some(
              (other) =>
                other !== path &&
                other.startsWith(dir) &&
                p.startsWith(other.slice(0, -'SKILL.md'.length)),
            ),
        )
        .map((p) => [p.slice(dir.length), files[p]]),
    )
    return {
      name,
      source,
      commit,
      id: source + '/' + path,
      files: contents,
      checkout,
      hooks,
      hookFiles: hooks
        ? Object.fromEntries(
            paths.filter((p) => /^(hooks|scripts)\//.test(p)).map((p) => [p, files[p]]),
          )
        : undefined,
    }
  })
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
  let bytes = 0
  const paths = (
    await api.filePaths(repository, token, commit, (p, mode, size) => {
      if (!wanted(p)) return
      bytes += size
      if (!['100644', '100755'].includes(mode) || bytes > limit)
        throw new Error('Unsupported skill tree entry or size')
    })
  ).filter(wanted)
  if (paths.length > 128) throw new Error('Too many skill files')
  const files: Files = Object.create(null)
  for (const p of paths) {
    if (!safePath(p)) throw new Error('Invalid skill path')
    const text = await api.readFile(repository, token, p, commit)
    if (text === undefined) throw new Error('Missing pinned skill file')
    files[p.slice(prefix.length)] = text
  }
  const skills = bundles(
    files,
    checkout ? 'checkout:' + repository.toLowerCase() : repository.toLowerCase() + ':' + path,
    commit,
    allowHooks,
    checkout,
  )
  if (!checkout && !skills.length) throw new Error('No SKILL.md found at this path')
  return { ...spec, commit, skills }
}

// Read committed blobs, never symlink targets or uncommitted files from a previous agent.
const scan = `
const git=(...args)=>require('node:child_process').execFileSync('git',args,{encoding:'utf8',maxBuffer:${limit}})
const paths=git('ls-tree','-rz','HEAD','--',...${JSON.stringify(skillRoots)}).split('\\0').filter(Boolean)
if(paths.length>128) throw Error('Too many skill files')
const files=Object.create(null)
let bytes=0
for(const entry of paths){
 const [mode,type,sha]=entry.split('\\t')[0].split(' ')
 if(!['100644','100755'].includes(mode)) throw Error('Invalid skill entry')
 const text=git('cat-file','blob',sha)
 if((bytes+=Buffer.byteLength(text))>${limit})throw Error('Skill size limit')
 files[entry.slice(entry.indexOf('\\t')+1)]=text
}
if(paths.length)console.log(JSON.stringify({sha:git('rev-parse','HEAD').trim(),files}))`
export async function checkoutSkills(backend: SandboxBackend, cwd: string, repository: string) {
  const result = await backend.execute(
    `cd ${shellEscapePosix(cwd)} && node -e ${shellEscapePosix(scan)}`,
  )
  if (result.exitCode !== 0) throw new Error('Cannot inspect checkout skills')
  if (!result.stdout.trim()) return []
  const { files, sha } = JSON.parse(result.stdout)
  return bundles(files, 'checkout:' + repository.toLowerCase(), sha, false, true)
}
