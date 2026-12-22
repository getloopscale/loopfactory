// The entry point of the transient unit `self-deploy/apply.ts` starts (#1188):
//
//   node --import tsx src/server/self-deploy/run-deploy.ts <plan.json>
//
// Every module it needs is imported statically, so the whole program is loaded before the deploy moves the
// checkout it was started from. It reads the production environment from the checkout's `.env.local`, as the
// services do, runs `selfDeploy` and writes the result where the `self-deploy` cron reads it. It never touches the
// database except through `pnpm db:migrate` and the restore of the backup it made.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

import { DEPLOY_LIMIT_MS, readServed, type DeployCommand } from '../dogfood/staging'
import { backup, configFromEnv, restoreDatabase } from '../ops/backup'

import { selfDeploy, writeResult, type DeployPlan } from './deploy'

/** Where production answers its health probe: the server on this host, never through the tunnel. */
export const PRODUCTION_URL = 'http://127.0.0.1:3000'

const tail = (text: string, lines = 5) => text.trim().split('\n').slice(-lines).join('\n')

const runCommand: DeployCommand = (command, args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, env, timeout: DEPLOY_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout))
        reject(new Error(tail(String(stderr)) || error.message))
      },
    )
  })

/** The environment of the services: this one with the checkout's `.env.local` over it. */
export function productionEnv(root: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = join(root, '.env.local')
  return existsSync(file) ? { ...env, ...parseEnv(readFileSync(file, 'utf8')) } : { ...env }
}

async function main(planPath: string) {
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as DeployPlan
  const env = productionEnv(plan.root, process.env)
  const backups = configFromEnv(env)
  const result = await selfDeploy(plan, {
    run: runCommand,
    env,
    served: () => readServed(PRODUCTION_URL),
    backup: async () => backup(backups).path,
    restore: async (dump) => restoreDatabase(backups, dump),
  }).catch((error: unknown) => ({
    attemptId: plan.attemptId,
    outcome: 'failed' as const,
    after: null,
    reason: `the deploy stopped: ${error instanceof Error ? error.message : String(error)}`,
  }))
  writeResult(plan.resultFile, result)
  console.log(JSON.stringify({ event: 'self_deploy', ...result }))
  process.exit(result.outcome === 'deployed' ? 0 : 1)
}

const argv1 = process.argv[1]
if (argv1 !== undefined && fileURLToPath(import.meta.url) === realpathSync(argv1)) {
  const planPath = process.argv[2]
  if (!planPath) {
    console.error('usage: run-deploy.ts <plan.json>')
    process.exit(2)
  }
  void main(planPath)
}
