import { defineCron } from 'loopzero/server/cron'

import { modeFromEnv } from '../coordinator/mode'
import { getDb } from '../db'
import { releaseCheckPass } from '../release-check/apply'
import { stagingFromEnv } from '../release-check/deps'
import { RELEASES_READ, type ReleaseSource } from '../release-check/facts'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { jobBackend } from '../factory/job-backend'
import { effectiveEnv } from '../factory/settings'
import { mainProcessOnly } from '../factory/worker-only'
import { githubPass } from '../github/budget-pass'
import { actionDeps } from '../panel/deps'

/**
 * Opens a release check round for the newest release of the factory's own repository that has none, whoever made
 * it: the releases are read from GitHub, not from what tasks delivered (#1190) (`release-check/`;
 * `FACTORY_RELEASE_CHECK_MODE`: `off`, `trial` by default, `auto`) and queues the `release-check-round` job that
 * runs it. A round is opened only when `FACTORY_RELEASE_CHECK_STAGING_URL` and `FACTORY_RELEASE_CHECK_STAGING_TOKEN` are
 * set: without a staging there is nowhere to run it. A round past its limit is ended first.
 */
export default defineCron('release-check', {
  schedule: '*/5 * * * *',
  concurrency: 'forbid',
  handler: mainProcessOnly(
    githubPass(
      'release-check',
      async () => {
        const mode = modeFromEnv(process.env, 'FACTORY_RELEASE_CHECK_MODE')
        if (mode === 'off') return
        let source: ReleaseSource
        try {
          const { github, api } = actionDeps()
          const token = async (repository: string) =>
            (await github.installationToken(repository)).token
          source = {
            releases: async (repository) => {
              const releases = []
              const access = await token(repository)
              for (let page = 1; ; page++) {
                const batch = await api.releasePage(repository, access, page)
                releases.push(...batch.releases.filter((r) => !r.tag.startsWith('pre/')))
                if (!batch.more || releases.length >= RELEASES_READ) return releases
              }
            },
            commitOf: async (repository, tag) =>
              api.commitOf(repository, await token(repository), tag),
          }
        } catch (error) {
          console.error(
            JSON.stringify({ event: 'release_check_not_configured', error: String(error) }),
          )
          return
        }
        // Without the token nothing could sign in, so the round would only wait for its limit.
        const stagingUrl = stagingFromEnv(await effectiveEnv(getDb()))?.url
        const result = await releaseCheckPass(getDb(), source, FACTORY_REPOSITORY, {
          mode,
          stagingUrl,
        })
        if (!result.started) return
        await jobBackend().enqueue({
          name: 'release-check-round',
          input: { roundId: result.started.id },
          idempotencyKey: `release-check-round-${result.started.id}`,
        })
        console.log(
          JSON.stringify({ event: 'release_check_round_started', mode, ...result.started }),
        )
      },
      { waitsForLimit: true },
    ),
  ),
})
