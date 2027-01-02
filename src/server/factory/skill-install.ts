import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import type { SkillBundle } from '../../shared/skills'
import { pluginDir, pluginFiles, type CodingRole } from './agent-plugin'
import { safePath, validSkillName } from './skill-source'
import {
  TOOL_GUARD_DIR,
  toolGuardPluginFiles,
  type ToolGuardConfig,
} from '../agents/hooks/tool-guard'

async function prepare(backend: SandboxBackend, command: string) {
  const result = await backend.execute(command)
  if (result.exitCode !== 0) throw new Error('Could not prepare isolated skill folders')
}

async function upload(
  backend: SandboxBackend,
  dir: string,
  files: Record<string, string>,
  executables: string[] = [],
  validate = safePath,
) {
  const folders = new Set<string>([dir])
  for (const path of Object.keys(files)) {
    if (!validate(path)) throw new Error('Invalid skill file path')
    folders.add(dir + '/' + path.split('/').slice(0, -1).join('/'))
  }
  await prepare(backend, `/bin/mkdir -p ${[...folders].map(shellEscapePosix).join(' ')}`)
  for (const [path, content] of Object.entries(files))
    await backend.uploadFile(dir + '/' + path, content)
  // Only restore Git's executable bit on files we just validated and uploaded.
  const targets = executables
    .filter((path) => Object.hasOwn(files, path))
    .map((path) => shellEscapePosix(dir + '/' + path))
  if (targets.length) await prepare(backend, '/bin/chmod u+x -- ' + targets.join(' '))
}

// An allowed hook can leave user settings, plugins or skills for either harness.
// In the sandbox only the session folders and Codex's placeholder login need to
// survive a pass. Never follow a replaced configuration root into the checkout.
export const resetSkills = [
  '/bin/rm -rf /tmp/factory-plugin-* /tmp/factory-codex-skills',
  'test -n "$HOME" && test "$HOME" != /',
  'test ! -L "$HOME/.agents" && test ! -L "$HOME/.claude" && test ! -L "$HOME/.codex"',
  '/bin/rm -rf "$HOME/.agents/skills" "$HOME/.claude.json" "$HOME/.claude.json.backup"*',
  '/bin/mkdir -p "$HOME/.claude" "$HOME/.codex"',
  '/usr/bin/find "$HOME/.claude" -mindepth 1 -maxdepth 1 ! -name projects -exec /bin/rm -rf -- {} +',
  '/usr/bin/find "$HOME/.codex" -mindepth 1 -maxdepth 1 ! -name sessions ! -name auth.json -exec /bin/rm -rf -- {} +',
].join(' && ')

async function uploadSkills(backend: SandboxBackend, dir: string, skills: SkillBundle[]) {
  const files: Record<string, string> = {}
  for (const skill of skills)
    for (const [path, text] of Object.entries(skill.files)) files[skill.name + '/' + path] = text
  const executables = skills.flatMap((skill) =>
    (skill.executables ?? []).map((path) => skill.name + '/' + path),
  )
  // The destination adds a validated name outside the source-relative path budget.
  await upload(backend, dir, files, executables, (path) => {
    const slash = path.indexOf('/')
    return slash > 0 && validSkillName(path.slice(0, slash)) && safePath(path.slice(slash + 1))
  })
}

/**
 * Installs the role's plugin, the selected skills and their hooks, and, when `guard` is given, the trust layer's
 * inline guard (#1957), which every pass gets, even one with no role and no skill.
 */
export async function installClaude(
  backend: SandboxBackend,
  role: CodingRole | undefined,
  skills?: SkillBundle[],
  guard?: ToolGuardConfig,
) {
  if (!role && !skills) {
    if (!guard) return ''
    await prepare(backend, resetSkills)
    await upload(backend, TOOL_GUARD_DIR, toolGuardPluginFiles(guard))
    return ' --setting-sources user --plugin-dir ' + TOOL_GUARD_DIR
  }
  const dir = role ? pluginDir(role) : '/tmp/factory-plugin-extra'
  const files: Record<string, string> = role
    ? pluginFiles(role, skills === undefined)
    : { '.claude-plugin/plugin.json': JSON.stringify({ name: 'factory-extra' }) }
  await prepare(backend, resetSkills)
  await upload(backend, dir, files)
  if (skills) await uploadSkills(backend, dir + '/skills', skills)
  let flags = ' --setting-sources user --plugin-dir ' + dir
  if (guard) {
    await upload(backend, TOOL_GUARD_DIR, toolGuardPluginFiles(guard))
    flags += ' --plugin-dir ' + TOOL_GUARD_DIR
  }
  const installed = new Set<string>()
  for (const skill of skills ?? []) {
    if (!skill.hooks || installed.has(skill.source)) continue
    installed.add(skill.source)
    const name = 'factory-hooks-' + installed.size
    const hookDir = '/tmp/factory-plugin-' + name
    await upload(
      backend,
      hookDir,
      {
        ...skill.hookFiles,
        '.claude-plugin/plugin.json': JSON.stringify({ name }),
        'hooks/hooks.json': skill.hooks,
      },
      skill.hookExecutables,
    )
    flags += ' --plugin-dir ' + hookDir
  }
  return flags
}

// Codex also discovers repository .agents/skills. Disable those original paths explicitly,
// including for an untrusted issue, and serve the selected copies under the user skill root.
const exclusions = `
const fs=require('node:fs'),path=require('node:path')
const entries=new Set(), ancestors=new Set()
let remaining=10000
function resolve(file){
 try{return fs.realpathSync(file)}
 catch(error){
  if(['ENOENT','ENOTDIR','ELOOP'].includes(error.code))return
  throw error
 }
}
// Codex follows linked collections. Keep both spellings of each manifest, except
// for the managed copy. Track ancestors only so a second alias gets its own exclusions.
const managed=resolve(path.join(process.env.HOME,'.agents/skills'))
function exclude(full){
 entries.add(full)
 const target=resolve(full)
 if(target&&(!managed||!target.startsWith(managed+path.sep)))entries.add(target)
}
function visit(dir){
 const real=resolve(dir)
 if(!real||ancestors.has(real)||!fs.statSync(real).isDirectory())return
 ancestors.add(real)
 for(const file of fs.readdirSync(real,{withFileTypes:true})){
  if(--remaining<0||file.name.includes('\uFFFD'))throw new Error('Cannot isolate checkout skills')
  const full=path.resolve(dir,file.name)
  if(file.name.toLowerCase()==='skill.md')exclude(full)
  if(file.isDirectory()||file.isSymbolicLink())visit(full)
 }
 ancestors.delete(real)
}
for(const root of ['.agents/skills','.codex/skills'])visit(root)
console.log('skills.config=['+[...entries].map(p=>'{path='+JSON.stringify(p)+',enabled=false}').join(',')+']')`
export async function installCodex(backend: SandboxBackend, skills: SkillBundle[]) {
  const dir = '/tmp/factory-codex-skills'
  await prepare(backend, resetSkills)
  await uploadSkills(backend, dir, skills)
  await prepare(backend, `/bin/mkdir -p "$HOME/.agents" && /bin/mv ${dir} "$HOME/.agents/skills"`)
  return `disabled=$(node -e ${shellEscapePosix(exclusions)}) && `
}
