// The entry point of the transient unit `self-deploy/apply.ts` starts (#1188):
//
//   node --import tsx src/server/self-deploy/run-deploy.ts <plan.json>
//
// Every module it needs is imported statically, so the whole program is loaded before the deploy moves the
// checkout it was started from. It resolves and checks the production environment before anything changes
// (`resolveProduction`), runs `selfDeploy` and writes the result where the `self-deploy` cron reads it. It reaches
// the database only through `pnpm db:migrate`, the backup it made and its restore, and one count of the busy tasks.
import { execFile, spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEPLOY_LIMIT_MS, readServed, type DeployCommand } from '../dogfood/staging'
import { backup, query, restoreDatabase } from '../ops/backup'

import { BUSY_STAGES } from './decide'
import {
  PROBE_PORT,
  resolveProduction,
  selfDeploy,
  writeResult,
  type DeployPlan,
  type DeployResult,
  type Probe,
} from './deploy'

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

/** The environment of the probe: the release's build serving only HTTP, with no job and no cron, on its own port. */
export const probeEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...env,
  PORT: String(PROBE_PORT),
  HOST: '127.0.0.1',
  FACTORY_SERVER_ONLY: '1',
  FACTORY_JOBS: 'off',
  FACTORY_CRONS: 'off',
})

function startProbe(root: string, env: NodeJS.ProcessEnv): Promise<Probe> {
  const child = spawn(join(root, 'node_modules', '.bin', 'loopzero'), ['start'], {
    cwd: root,
    env: probeEnv(env),
    stdio: 'ignore',
  })
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  return Promise.resolve({
    url: `http://127.0.0.1:${PROBE_PORT}`,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      const killed = setTimeout(() => child.kill('SIGKILL'), 60_000)
      await exited
      clearTimeout(killed)
    },
  })
}

/** A count psql printed; anything else throws, so an unread count never lets a deploy through. */
export function countOf(printed: string): number {
  const text = printed.trim()
  if (!/^\d+$/.test(text))
    throw new Error(`the busy tasks could not be counted: ${JSON.stringify(text)}`)
  return Number(text)
}

async function main(planPath: string) {
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as DeployPlan
  const failed = (reason: string): DeployResult => ({
    attemptId: plan.attemptId,
    outcome: 'failed',
    after: null,
    reason,
  })
  let result: DeployResult
  try {
    const { env, backups } = await resolveProduction(runCommand, plan.root, process.env)
    const stages = BUSY_STAGES.map((stage) => `'${stage}'`).join(', ')
    result = await selfDeploy(plan, {
      run: runCommand,
      env,
      served: (url) => readServed(url),
      busyTasks: async () =>
        countOf(query(backups, `select count(*) from task where stage in (${stages})`)),
      backup: async () => backup(backups).path,
      restore: async (dump) => restoreDatabase(backups, dump),
      probe: () => startProbe(plan.root, env),
    }).catch((error: unknown) =>
      failed(`the deploy stopped: ${error instanceof Error ? error.message : String(error)}`),
    )
  } catch (error) {
    result = {
      ...failed(
        `production's database could not be told for sure: ${error instanceof Error ? error.message : String(error)}; nothing changed`,
      ),
      after: plan.before,
    }
  }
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
