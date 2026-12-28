import { defineCron } from 'loopzero/server/cron'

import { getDb } from '../db'
import { factoryDeps } from '../factory/deps'
import { mainProcessOnly } from '../factory/worker-only'
import { createIssuesApi, issueOpener } from '../github/issues-api'
import { baselineFromEnv } from '../metrics/comparison'
import { measure, measureLog } from '../metrics/measure'
import { configWatchLog, pollConfigurationWatches } from '../factory/config-watch'
import { createGithubApi } from '../github/pulls'
import { githubPass } from '../github/budget-pass'

/**
 * The factory measures itself every hour: its indicators as daily points, and the control bands read on
 * them. A broken rule is recorded; a 3 sigma point opens an issue. With `FACTORY_BASELINE_FROM` set, each
 * indicator's last week is compared with the four weeks before that date. Then the integrations of held agent
 * configuration the factory made by itself are watched, and one whose indicators left their band gets a revert
 * that a person merges or closes (#1657). Nothing here involves a model, and nothing merges.
 */
export default defineCron('measure', {
  schedule: '17 * * * *',
  concurrency: 'forbid',
  // A worker-only process leaves the crons to the main one (see worker-only.ts).
  handler: mainProcessOnly(
    githubPass('measure', async () => {
      let deps
      let baselineFrom
      try {
        deps = factoryDeps()
        baselineFrom = baselineFromEnv(process.env)
      } catch (error) {
        console.error(JSON.stringify({ event: 'measure_not_configured', error: String(error) }))
        return
      }
      const open = issueOpener(deps.github, createIssuesApi())
      const result = await measure({
        db: getDb(),
        baselineFrom,
        openIssue: async (repository, title, body) => (await open(repository, { title, body })).url,
      })
      for (const line of measureLog(result, baselineFrom)) console.log(line)
      // After a change to its own agents that the factory integrated by itself, an indicator out of its band opens a revert.
      const watched = await pollConfigurationWatches({
        db: getDb(),
        github: deps.github,
        api: createGithubApi(),
        issues: createIssuesApi(),
        ownRepository: deps.ownRepository,
      })
      const line = configWatchLog(watched)
      if (line) (watched.errors.length > 0 ? console.error : console.log)(line)
    }),
  ),
})
