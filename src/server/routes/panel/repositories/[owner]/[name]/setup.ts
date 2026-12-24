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
      const has = (name: string) => {
        const command = scripts[name]?.trim()
        return Boolean(command && !/^(?:echo\s[^;&]*(?:&&|;)\s*)?exit\s+1\s*;?$/i.test(command))
      }
      const ordinary = ['test', 'typecheck', 'lint', 'build'].filter(has)
      const checks = ordinary.map(
        (name) => `${name}: ${manager} ${name === 'test' ? 'test' : 'run ' + name}`,
      )
      // The factory already runs the ordinary checks on the merged commit.
      const alreadyRun = new Set(
        ordinary.flatMap((name) => [
          scripts[name].trim(),
          `${manager} run ${name}`,
          `${manager} ${name}`,
        ]),
      )
      const integration = ['test:integration', 'test:e2e', 'e2e'].find(
        (name) => has(name) && !alreadyRun.has(scripts[name].trim()),
      )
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
