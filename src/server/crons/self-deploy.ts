import { defineCron } from 'loopzero/server/cron'

import { modeFromEnv } from '../coordinator/mode'
import { getDb } from '../db'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { buildCommit } from '../factory/build-identity'
import { effectiveEnv } from '../factory/settings'
import { mainProcessOnly } from '../factory/worker-only'
import { githubPass } from '../github/budget-pass'
import { actionDeps } from '../panel/deps'
import { stagingGate } from '../release-check/gate'
import { selfDeployPass, settleAttempts } from '../self-deploy/apply'
import { launchDeploy, remoteTags, unitActive } from '../self-deploy/deploy'
import type { DeploySource } from '../self-deploy/facts'
import { readResult, stateDir } from '../self-deploy/results'

/** The decision over gated releases: it asks GitHub, so it runs under the rate-limit gate. */
const decide = githubPass(
  'self-deploy',
  async () => {
    const mode = modeFromEnv(process.env, 'FACTORY_SELF_DEPLOY_MODE')
    if (mode === 'off') return
    let source: DeploySource
    try {
      const { github, api } = actionDeps()
      const token = async (repository: string) => (await github.installationToken(repository)).token
      source = {
        releases: async (repository, page) =>
          api.releasePage(repository, await token(repository), page),
        tagSnapshot: () => remoteTags(process.env),
        githubTags: async (repository) => api.tagCommits(repository, await token(repository)),
        commitOf: async (repository, tag) => api.commitOf(repository, await token(repository), tag),
        contains: async (repository, descendant, ancestor) =>
          api.contains(repository, await token(repository), descendant, ancestor),
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'self_deploy_not_configured', error: String(error) }))
      return
    }
    const dir = stateDir(process.env)
    const decision = await selfDeployPass(
      getDb(),
      source,
      FACTORY_REPOSITORY,
      { mode, served: buildCommit(), stateDir: dir },
      {
        unitActive,
        gate: stagingGate(await effectiveEnv(getDb())),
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
 * Gate one release at a time and deploy the newest eligible commit. The transient unit survives
 * the restart of this process. A later pass settles its result even when new deploys are off.
 */
export default defineCron('self-deploy', {
  schedule: '* * * * *',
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
