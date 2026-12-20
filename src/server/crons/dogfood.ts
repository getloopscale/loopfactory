import { defineCron } from 'loopzero/server/cron'

import { modeFromEnv } from '../coordinator/mode'
import { getDb } from '../db'
import { dogfoodPass } from '../dogfood/apply'
import { stagingFromEnv } from '../dogfood/deps'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { jobBackend } from '../factory/job-backend'
import { effectiveEnv } from '../factory/settings'
import { mainProcessOnly } from '../factory/worker-only'

/**
 * Opens a dogfooding round for the newest release of the factory's own repository that has none (`dogfood/`;
 * `FACTORY_DOGFOOD_MODE`: `off`, `trial` by default, `auto`) and queues the `dogfood-round` job that
 * runs it. A round is opened only when `FACTORY_DOGFOOD_STAGING_URL` and `FACTORY_DOGFOOD_STAGING_TOKEN` are
 * set: without a staging there is nowhere to run it. A round past its limit is ended first.
 */
export default defineCron('dogfood', {
  schedule: '*/5 * * * *',
  concurrency: 'forbid',
  handler: mainProcessOnly(async () => {
    const mode = modeFromEnv(process.env, 'FACTORY_DOGFOOD_MODE')
    if (mode === 'off') return
    // Without the token nothing could sign in, so the round would only wait for its limit.
    const stagingUrl = stagingFromEnv(await effectiveEnv(getDb()))?.url
    const result = await dogfoodPass(getDb(), FACTORY_REPOSITORY, { mode, stagingUrl })
    if (!result.started) return
    await jobBackend().enqueue({
      name: 'dogfood-round',
      input: { roundId: result.started.id },
      idempotencyKey: `dogfood-round-${result.started.id}`,
    })
    console.log(JSON.stringify({ event: 'dogfood_round_started', mode, ...result.started }))
  }),
})
