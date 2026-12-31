import { defineCron } from 'loopzero/server/cron'

import { getDb } from '../db'
import { factoryDeps } from '../factory/deps'
import { endRecoveredWatches, pollWatches, refreshRevertStates, watchLog } from '../factory/watch'
import { createGithubApi } from '../github/pulls'
import { mainProcessOnly } from '../factory/worker-only'
import { githubPass } from '../github/budget-pass'

/**
 * Watches the default branch after a release, every minute. A red merge commit gets a pull request
 * that reverts it, which a person merges or closes. The factory never merges it.
 */
export default defineCron('watch-main', {
  schedule: '* * * * *',
  concurrency: 'forbid',
  // A worker-only process leaves the crons to the main one (see worker-only.ts).
  handler: mainProcessOnly(
    githubPass(
      'watch-main',
      async () => {
        let deps
        try {
          deps = factoryDeps()
        } catch (error) {
          console.error(
            JSON.stringify({ event: 'watch_main_not_configured', error: String(error) }),
          )
          return
        }
        const result = await pollWatches({
          db: getDb(),
          github: deps.github,
          api: createGithubApi(),
        })
        const line = watchLog(result)
        if (line) (result.errors.length > 0 ? console.error : console.log)(line)
        // A red watch a later green release passed leaves the inbox (#1965); each step on its own, so one
        // that fails does not stop the other.
        try {
          const ended = await endRecoveredWatches(getDb())
          if (ended.length > 0)
            console.log(JSON.stringify({ event: 'watch_main_recovered', ended }))
        } catch (error) {
          console.error(
            JSON.stringify({ event: 'watch_main_recovered_failed', error: String(error) }),
          )
        }
        try {
          const reverts = await refreshRevertStates({
            db: getDb(),
            github: deps.github,
            api: createGithubApi(),
          })
          if (reverts.errors.length > 0)
            console.error(JSON.stringify({ event: 'watch_main_reverts', ...reverts }))
        } catch (error) {
          console.error(
            JSON.stringify({ event: 'watch_main_reverts_failed', error: String(error) }),
          )
        }
      },
      { waitsForLimit: true },
    ),
  ),
})
