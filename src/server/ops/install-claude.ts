import { execFileSync, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CLAUDE_CODE_VERSION } from '../factory/harness-claude'

function version(binary: string) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 10_000 })
  return result.status === 0 ? result.stdout : undefined
}

/** Manage only the service user's installation. A custom FACTORY_CLAUDE_BIN belongs to the owner. */
export function installClaude(
  prefix = join(homedir(), '.local'),
  readVersion = version,
  install = (args: string[]) => {
    execFileSync('npm', args, { stdio: 'inherit' })
  },
) {
  const reported = readVersion(join(prefix, 'bin', 'claude'))
  if (reported?.trim().split(/\s+/)[0] === CLAUDE_CODE_VERSION) return
  install(['i', '-g', '--prefix', prefix, `@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`])
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  installClaude()
}
