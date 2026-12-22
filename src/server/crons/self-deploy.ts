import { execFile } from 'node:child_process'

import { defineCron } from 'loopzero/server/cron'

import { modeFromEnv } from '../coordinator/mode'
import { getDb } from '../db'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { buildCommit } from '../factory/build-identity'
import { mainProcessOnly } from '../factory/worker-only'
import { hostDeps, selfDeployPass } from '../self-deploy/apply'
import { selfDeployFacts, selfDeployStore, type Git } from '../self-deploy/facts'

/** git in the production checkout, never throwing: the exit code says what it answered. */
const git =
  (cwd: string): Git =>
  (args) =>
    new Promise((resolve) => {
      execFile('git', args, { cwd, timeout: 120_000 }, (error, stdout) => {
        const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0
        resolve({ code, stdout: String(stdout) })
      })
    })

/**
 * Moves production to the newest release of the factory's own repository whose dogfood round on staging passed
 * (`self-deploy/`, #1188; `FACTORY_SELF_DEPLOY_MODE`: `off`, `trial` by default, `auto`). The deploy runs in a
 * transient unit of its own, since it restarts this process; this pass only decides, records and launches, and
 * records how an earlier deploy ended.
 */
export default defineCron('self-deploy', {
  schedule: '*/10 * * * *',
  concurrency: 'forbid',
  handler: mainProcessOnly(async () => {
    const mode = modeFromEnv(process.env, 'FACTORY_SELF_DEPLOY_MODE')
    if (mode === 'off') return
    const db = getDb()
    const root = process.cwd()
    const host = hostDeps(process.env, { root, repository: FACTORY_REPOSITORY })
    const result = await selfDeployPass(mode, {
      ...host,
      store: selfDeployStore(db),
      readFacts: () =>
        selfDeployFacts(db, FACTORY_REPOSITORY, {
          served: buildCommit(),
          git: git(root),
          remote: process.env.FACTORY_SELF_DEPLOY_REMOTE?.trim() || 'origin',
        }),
    })
    if (result.recorded !== undefined || result.ended.length)
      console.log(JSON.stringify({ event: 'self_deploy_pass', mode, ...result }))
  }),
})
