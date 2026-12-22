// The entry point of the transient unit `self-deploy/apply.ts` starts (#1188):
//
//   node --import tsx src/server/self-deploy/run-deploy.ts <plan.json>
//
// Every module it needs is imported statically, so the whole program is loaded before the deploy moves the
// checkout it was started from. It resolves and checks the production environment before anything changes
// (`resolveProduction`), runs `selfDeploy` and writes the result where the `self-deploy` cron reads it. It reaches
// the database only through `pnpm db:migrate`, the backup it made and its restore, and two reads: the busy tasks and
// the newest release.
import { execFile } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { DEPLOY_LIMIT_MS, readServed } from '../dogfood/staging'
import { backup, query, restoreDatabase } from '../ops/backup'

import { BUSY_STAGES } from './decide'
import {
  newestReleaseQuery,
  resolveProduction,
  selfDeploy,
  supersededBy,
  writeResult,
  type DeployPlan,
  type ProductionCommand,
  type DeployResult,
} from './deploy'
import { openGate, shutGate } from './gate'

const tail = (text: string, lines = 5) => text.trim().split('\n').slice(-lines).join('\n')

const runCommand: ProductionCommand = (command, args, { cwd, env, timeoutMs }) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, env, timeout: timeoutMs ?? DEPLOY_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout))
        reject(new Error(tail(String(stderr)) || error.message))
      },
    )
  })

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
    // systemd stops the unit past RuntimeMaxSec with SIGTERM: the gate opens, so the factory's crons and the panel
    // do not wait for it to expire, and the attempt is recorded as stopped.
    process.once('SIGTERM', () => {
      openGate(env)
      writeResult(
        plan.resultFile,
        failed('systemd stopped the deploy before it ended; production may need a person'),
      )
      process.exit(1)
    })
    const stages = BUSY_STAGES.map((stage) => `'${stage}'`).join(', ')
    const newest = newestReleaseQuery(plan.repository)
    result = await selfDeploy(plan, {
      run: runCommand,
      env,
      served: (url, limitMs) => readServed(url, fetch, limitMs),
      busyTasks: async () =>
        countOf(query(backups, `select count(*) from task where stage in (${stages})`)),
      superseded: async () => supersededBy(query(backups, newest), plan),
      gate: { shut: () => shutGate(env, plan.attemptId), open: () => openGate(env) },
      backup: async () => {
        const { path, sha256 } = backup(backups)
        return { path, sha256 }
      },
      restore: async (dump) => restoreDatabase(backups, dump.path, dump.sha256),
    }).catch((error: unknown) => {
      // An error selfDeploy did not handle leaves production in a state nobody knows: the gate opens so the person
      // who must look has the panel, as after a failed rollback.
      openGate(env)
      return failed(`the deploy stopped: ${error instanceof Error ? error.message : String(error)}`)
    })
  } catch (error) {
    result = {
      ...failed(
        `production's database could not be told for sure: ${error instanceof Error ? error.message : String(error)}; nothing changed`,
      ),
      // Nothing was stopped, but production was not read either: the probe of the next pass says what it serves.
      after: null,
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
