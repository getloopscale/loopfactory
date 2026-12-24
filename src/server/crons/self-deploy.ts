import { defineCron } from 'loopzero/server/cron'

import { modeFromEnv } from '../coordinator/mode'
import { gateFromEnv } from '../self-deploy/gate'
import { readTags } from '../self-deploy/tags'
import { getDb } from '../db'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { readServed } from '../release-check/staging'
import { releaseBranchOf } from '../factory/branches'
import { mainProcessOnly } from '../factory/worker-only'
import { githubPass } from '../github/budget-pass'
import { actionDeps } from '../panel/deps'
import { selfDeployPass, settleAttempts } from '../self-deploy/apply'
import { launchDeploy, unitActive, PRODUCTION_URL } from '../self-deploy/deploy'
import type { DeploySource } from '../self-deploy/facts'
import { readResult, stateDir } from '../self-deploy/results'

/** The decision over the current tag window: it asks GitHub, so it runs under the rate-limit gate. */
const decide = githubPass(
  'self-deploy',
  async () => {
    const mode = modeFromEnv(process.env, 'FACTORY_SELF_DEPLOY_MODE')
    if (mode === 'off') return
    // One token per pass, requested only if a comparison is needed.
    const compare = async (repository: string) => {
      const { github, api } = actionDeps()
      return { api, token: (await github.installationToken(repository)).token }
    }
    let client: ReturnType<typeof compare> | undefined
    const source: DeploySource = {
      tags: () => readTags(process.env.FACTORY_SELF_DEPLOY_REMOTE?.trim() || 'origin'),
      releaseHead: async (repository, releaseBranch) => {
        const { api, token } = await (client ??= compare(repository))
        const branch = await releaseBranchOf(api, repository, token, { releaseBranch })
        if (!branch?.trim()) throw new Error('Missing release branch for ' + repository)
        return api.branchHead(repository, token, branch)
      },
      contains: async (repository, descendant, ancestor) => {
        const { api, token } = await (client ??= compare(repository))
        return api.contains(repository, token, descendant, ancestor)
      },
    }
    const dir = stateDir(process.env)
    const health = await readServed(
      process.env.FACTORY_SELF_DEPLOY_HEALTH_URL?.trim() || PRODUCTION_URL,
    )
    const decision = await selfDeployPass(
      getDb(),
      source,
      FACTORY_REPOSITORY,
      {
        mode,
        served: 'commit' in health ? health.commit : null,
        servedError: 'error' in health ? health.error : undefined,
        stateDir: dir,
      },
      {
        unitActive,
        gate: async (version) => gateFromEnv(version, process.env),
        launch: async (attempt) => {
          const unit = await launchDeploy(attempt, { stateDir: dir, env: process.env })
          console.log(JSON.stringify({ event: 'self_deploy_started', unit, ...attempt }))
        },
      },
    )
    if (decision.action !== 'none')
      console.log(JSON.stringify({ event: 'self_deploy_decision', mode, ...decision }))
  },
  { waitsForLimit: true },
)

/**
 * Moves production to the newest descendant with a passed staging gate (#1306) (`self-deploy/`; `FACTORY_SELF_DEPLOY_MODE`: `off`, `trial` by default, `auto`). The deploy runs in a
 * transient unit of its own, since it restarts this process; its result is settled on a later pass.
 */
export default defineCron('self-deploy', {
  schedule: '*/2 * * * *',
  concurrency: 'forbid',
  handler: mainProcessOnly(async () => {
    // A `deploying` row holds the start of every run until it is settled, and settling reads only files and
    // systemd: it runs on every pass, whatever the mode, GitHub's configuration or its budget.
    await settleAttempts(
      getDb(),
      stateDir(process.env),
      { unitActive, read: (path) => readResult(path) },
      new Date(),
    )
    return decide()
  }),
})
