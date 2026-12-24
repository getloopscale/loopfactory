import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../../../db'
import { githubAppFromEnv } from '../../../../../factory/deps'
import { repoFile, repoTree } from '../../../../../factory/repo-reader'
import { ownerOnly } from '../../../../../panel/policy'

const manifest = z.object({
  packageManager: z.string().optional(),
  scripts: z.record(z.string(), z.string()),
})

function installFor(manager: string | undefined, files: string[]) {
  const name = manager?.split('@')[0]
  if (name === 'pnpm' || (!name && files.includes('pnpm-lock.yaml'))) {
    const frozen = files.includes('pnpm-lock.yaml') ? ' --frozen-lockfile' : ''
    return { manager: 'pnpm', install: 'corepack enable && pnpm install' + frozen }
  }
  if (name === 'yarn' || (!name && files.includes('yarn.lock'))) {
    return { manager: 'yarn', install: 'corepack enable && yarn install' }
  }
  if (name ? name !== 'npm' : files.includes('bun.lock') || files.includes('bun.lockb')) return null
  const locked = files.includes('package-lock.json') || files.includes('npm-shrinkwrap.json')
  return { manager: 'npm', install: locked ? 'npm ci' : 'npm install' }
}

// Compare the commands behind direct aliases while keeping the proposed script names intact.
function scriptCommand(scripts: Record<string, string>, name: string): string | undefined {
  const seen = new Set<string>()
  while (Object.hasOwn(scripts, name) && !seen.has(name)) {
    seen.add(name)
    const command = scripts[name].trim()
    if (!command || /^(?:echo\s[^;&]*(?:&&|;)\s*)?exit\s+1\s*;?$/i.test(command)) return
    const alias = /^(npm|pnpm|yarn)\s+(?:(run|run-script)\s+)?(['"]?)([\w:.-]+)\3$/.exec(command)
    if (!alias) return command
    const [, manager, run, , target] = alias
    name = manager === 'npm' && !run && (target === 't' || target === 'tst') ? 'test' : target
    // A bare command can also be a built-in or a binary, e.g. yarn vitest.
    if (!run && !Object.hasOwn(scripts, name)) return command
  }
}

/** If the model failed, offer only known commands supported by the project's own manifest.
 * Never interpolate script bodies or arbitrary package manager names into a command. */
export const GET = route()
  .policy(ownerOnly)
  .params(z.object({ owner: z.string().max(100), name: z.string().max(100) }))
  .handler(async ({ params }) => {
    const repository = `${params.owner}/${params.name}`
    try {
      const deps = { db: getDb(), github: githubAppFromEnv() }
      const files = await repoTree(deps, repository, 'root')
      if (!files.includes('package.json')) return null
      const { packageManager, scripts } = manifest.parse(
        JSON.parse(await repoFile(deps, repository, 'package.json')),
      )
      const setup = installFor(packageManager, files)
      if (!setup) return null
      const { manager, install } = setup
      // The factory already runs the ordinary checks on the merged commit.
      const alreadyRun = new Set<string>()
      const checks: string[] = []
      for (const name of ['test', 'typecheck', 'lint', 'build']) {
        const command = scriptCommand(scripts, name)
        if (!command || alreadyRun.has(command)) continue
        alreadyRun.add(command)
        checks.push(`${name}: ${manager} ${name === 'test' ? 'test' : 'run ' + name}`)
      }
      const integration = ['test:integration', 'test:e2e', 'e2e'].find((name) => {
        const command = scriptCommand(scripts, name)
        return command && !alreadyRun.has(command)
      })
      return {
        checks: checks.length ? [`install: ${install}`, ...checks].join('\n') : null,
        integration: integration ? `integration: ${manager} run ${integration}` : null,
      }
    } catch {
      // No readable manifest, so leave the original assistant error in place.
      return null
    }
  })
  .build()
