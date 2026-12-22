import { defineCron } from 'loopzero/server/cron'

import { modeFromEnv } from '../coordinator/mode'
import { getDb } from '../db'
import { releaseCheckPass } from '../release-check/apply'
import { stagingFromEnv } from '../release-check/deps'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { jobBackend } from '../factory/job-backend'
import { effectiveEnv } from '../factory/settings'
import { mainProcessOnly } from '../factory/worker-only'

/**
 * Opens a release check round for the newest release of the factory's own repository that has none (`release-check/`;
 * `FACTORY_RELEASE_CHECK_MODE`: `off`, `trial` by default, `auto`) and queues the `release-check-round` job that
 * runs it. A round is opened only when `FACTORY_RELEASE_CHECK_STAGING_URL` and `FACTORY_RELEASE_CHECK_STAGING_TOKEN` are
 * set: without a staging there is nowhere to run it. A round past its limit is ended first.
 */
export default defineCron('release-check', {
  schedule: '*/5 * * * *',
  concurrency: 'forbid',
  handler: mainProcessOnly(async () => {
    const mode = modeFromEnv(process.env, 'FACTORY_RELEASE_CHECK_MODE')
    if (mode === 'off') return
    // Without the token nothing could sign in, so the round would only wait for its limit.
    const stagingUrl = stagingFromEnv(await effectiveEnv(getDb()))?.url
    const result = await releaseCheckPass(getDb(), FACTORY_REPOSITORY, { mode, stagingUrl })
    if (!result.started) return
    await jobBackend().enqueue({
      name: 'release-check-round',
      input: { roundId: result.started.id },
      idempotencyKey: `release-check-round-${result.started.id}`,
    })
    console.log(JSON.stringify({ event: 'release_check_round_started', mode, ...result.started }))
  }),
})
