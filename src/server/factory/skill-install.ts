import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import type { SkillBundle } from '../../shared/skills'
import { pluginDir, pluginFiles, type CodingRole } from './agent-plugin'
import { safePath } from './skill-source'

async function prepare(backend: SandboxBackend, command: string) {
  const result = await backend.execute(command)
  if (result.exitCode !== 0) throw new Error('Could not prepare isolated skill folders')
}

async function upload(backend: SandboxBackend, dir: string, files: Record<string, string>) {
  const folders = new Set<string>([dir])
  for (const path of Object.keys(files)) {
    if (!safePath(path)) throw new Error('Invalid skill file path')
    folders.add(dir + '/' + path.split('/').slice(0, -1).join('/'))
  }
  await prepare(backend, `mkdir -p ${[...folders].map(shellEscapePosix).join(' ')}`)
  for (const [path, content] of Object.entries(files))
    await backend.uploadFile(dir + '/' + path, content)
}

// Only the factory owns these directories in the sandbox. Replace them even for an empty selection.
const reset = 'rm -rf /tmp/factory-plugin-* /tmp/factory-codex-skills "$HOME/.agents/skills"'

function skillFiles(skills: SkillBundle[]) {
  const files: Record<string, string> = {}
  for (const skill of skills)
    for (const [path, text] of Object.entries(skill.files)) files[skill.name + '/' + path] = text
  return files
}

export async function installClaude(
  backend: SandboxBackend,
  role: CodingRole | undefined,
  skills?: SkillBundle[],
) {
  if (!role && !skills) return ''
  const dir = role ? pluginDir(role) : '/tmp/factory-plugin-extra'
  const files: Record<string, string> = role
    ? pluginFiles(role, skills === undefined)
    : { '.claude-plugin/plugin.json': JSON.stringify({ name: 'factory-extra' }) }
  await prepare(backend, reset)
  await upload(backend, dir, files)
  if (skills) await upload(backend, dir + '/skills', skillFiles(skills))
  let flags = ' --setting-sources user --plugin-dir ' + dir
  const installed = new Set<string>()
  for (const skill of skills ?? []) {
    if (!skill.hooks || installed.has(skill.source)) continue
    installed.add(skill.source)
    const name = 'factory-hooks-' + installed.size
    const hookDir = '/tmp/factory-plugin-' + name
    await upload(backend, hookDir, {
      ...skill.hookFiles,
      '.claude-plugin/plugin.json': JSON.stringify({ name }),
      'hooks/hooks.json': skill.hooks,
    })
    flags += ' --plugin-dir ' + hookDir
  }
  return flags
}

// Codex also discovers repository .agents/skills. Disable those original paths explicitly,
// including for an untrusted issue, and serve the selected copies under the user skill root.
const exclusions = `
const fs=require('node:fs'),path=require('node:path')
const entries=[]
function visit(dir){
 if(!fs.existsSync(dir))return
 for(const file of fs.readdirSync(dir,{withFileTypes:true})){
  const full=path.resolve(dir,file.name)
  if(file.isSymbolicLink())throw Error('Skill links are unsupported')
  if(file.isDirectory())visit(full)
  else if(file.name.toLowerCase()==='skill.md')entries.push('{path='+JSON.stringify(full)+',enabled=false}')
 }
}
for(const root of ['.agents/skills','.codex/skills'])visit(root)
console.log('skills.config=['+entries.join(',')+']')`
export async function installCodex(backend: SandboxBackend, skills: SkillBundle[]) {
  const dir = '/tmp/factory-codex-skills'
  await prepare(backend, reset)
  await upload(backend, dir, skillFiles(skills))
  await prepare(backend, `mkdir -p "$HOME/.agents" && mv ${dir} "$HOME/.agents/skills"`)
  return `disabled=$(node -e ${shellEscapePosix(exclusions)}) && `
}
