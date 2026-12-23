import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import type { SkillRole } from '../../shared/panel'
import { pluginDir, pluginFiles } from './agent-plugin'
import type { SkillBundle } from './skill-source'

const CODEX_ROOT = '/tmp/factory-codex'
async function must(backend: SandboxBackend, command: string) {
  const result = await backend.execute(command)
  if (result.exitCode !== 0 || result.timedOut) throw new Error('Could not prepare agent skills')
  return result.stdout
}

/** Replace all factory-managed folders, including those left by a different role on a restored disk. */
export async function installSkills(
  backend: SandboxBackend,
  engine: 'claude-code' | 'codex',
  role: SkillRole,
  skills: SkillBundle[] | undefined,
  cwd: string,
) {
  const claude = engine === 'claude-code'
  const dir = claude ? pluginDir(role) : CODEX_ROOT
  const selected: Record<string, string> | undefined =
    skills &&
    Object.fromEntries(
      skills.flatMap((skill) =>
        Object.entries(skill.files).map(([file, text]) => [
          'skills/' + skill.name + '/' + file,
          text,
        ]),
      ),
    )
  const files: Record<string, string> = claude ? pluginFiles(role, selected) : (selected ?? {})
  const dirs = new Set([
    dir + '/skills',
    ...Object.keys(files).map((path) => dir + '/' + path.slice(0, path.lastIndexOf('/'))),
  ])
  await must(
    backend,
    'rm -rf /tmp/factory-plugin-* ' +
      CODEX_ROOT +
      ' && mkdir -p ' +
      [...dirs].map(shellEscapePosix).join(' '),
  )
  for (const [file, text] of Object.entries(files)) await backend.uploadFile(dir + '/' + file, text)
  if (claude) return ' --setting-sources user --plugin-dir ' + dir

  // Keep the login and sessions intact. Disable checkout copies by path, including untracked ones.
  await must(
    backend,
    'mkdir -p "$HOME/.agents" && rm -rf "$HOME/.agents/skills" "$HOME/.codex/skills" && ln -s ' +
      dir +
      '/skills "$HOME/.agents/skills"',
  )
  const list = await must(
    backend,
    'cd ' +
      shellEscapePosix(cwd) +
      ' && for root in .agents/skills .codex/skills; do if test -d "$root"; then find -L "$PWD/$root" -iname SKILL.md -print0 || exit 1; fi; done',
  )
  const disabled = list
    .split('\0')
    .filter(Boolean)
    .map((path) => '{path=' + JSON.stringify(path) + ',enabled=false}')
  return (
    ' -c skills.bundled.enabled=false -c ' +
    shellEscapePosix('skills.config=[' + disabled.join(',') + ']')
  )
}
