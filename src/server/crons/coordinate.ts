import { defineCron } from 'loopzero/server/cron'

import { coordinate } from '../coordinator/coordinate'
import { maintainHolds } from '../coordinator/queue-hold'
import { modelUnblocker } from '../coordinator/unblocker'
import { modelRedesignDrafter, modelScopeDrafter } from '../coordinator/draft'
import { modelSameDefectJudge } from '../coordinator/review-same-defect'
import { modelSecurityJudge } from '../coordinator/security-judgement'
import { evolveLog } from '../coordinator/evolve'
import { evolve, evolveDeps } from '../coordinator/evolve-apply'
import { coordinatorModeFromEnv } from '../coordinator/mode'
import { releaseTrainSkips } from '../coordinator/release-facts'
import { reviewPatternModeFromEnv } from '../coordinator/review-pattern'
import { reviewPatterns, reviewPatternStep } from '../coordinator/review-pattern-apply'
import { releaseModeFromEnv } from '../factory/deps'
import { getDb } from '../db'
import { mainProcessOnly } from '../factory/worker-only'
import { fetchIssue, listOpenIssues } from '../github/issues'
import { createIssuesApi } from '../github/issues-api'
import { actionDeps } from '../panel/deps'
import { githubPass } from '../github/budget-pass'
import { createPromotionApi } from '../github/promotion-api'

/**
 * The coordinator's pass, every ten minutes: the exceptions of the factory's tasks, one action from a
 * closed set for each, applied through the panel's own actions and recorded (`coordinator/`). Then Evolve:
 * a failure that repeats on three tasks in a week becomes an issue for the factory, and its effect is
 * measured a week after it closes (`coordinator/evolve.ts`). In `trial`, the default, it records what it
 * would do and applies nothing, and Evolve only logs what it would file; `off` skips the pass. The holds of a
 * `prioritise` decision are kept and released first, in every mode and without a configuration: a hold made in
 * `auto` lasts until its fix ends, whatever the mode is now.
 */
export default defineCron('coordinate', {
  schedule: '*/10 * * * *',
  concurrency: 'forbid',
  // A worker-only process leaves the crons to the main one (see worker-only.ts).
  handler: mainProcessOnly(
    githubPass('coordinate', async () => {
      await maintainHolds(getDb())
      const mode = coordinatorModeFromEnv(process.env)
      // The review patterns have a mode of their own, so they run whatever the coordinator's is.
      const patternMode = reviewPatternModeFromEnv(process.env)
      await reviewPatternStep(
        () => reviewPatterns(getDb(), patternMode),
        patternMode,
        console.log,
        console.error,
      )
      if (mode === 'off') return
      let deps
      try {
        deps = {
          ...actionDeps(),
          issues: createIssuesApi(),
          readIssue: (repo: string, number: number, token: string) =>
            fetchIssue(repo, number, token),
          listOpenIssues: (repo: string, label: string | null, token: string) =>
            listOpenIssues(repo, label, token),
          drafter: modelScopeDrafter(),
          redesigner: modelRedesignDrafter(),
          sameDefectJudge: modelSameDefectJudge(),
          judge: modelSecurityJudge(),
          unblocker: modelUnblocker(),
          releaseMode: releaseModeFromEnv(process.env),
          ciChecks: createPromotionApi(),
        }
      } catch (error) {
        console.error(JSON.stringify({ event: 'coordinate_not_configured', error: String(error) }))
        return
      }
      const result = await coordinate(deps, mode)
      const skipped = await releaseTrainSkips({ db: deps.db, releaseMode: deps.releaseMode })
      if (skipped.length > 0)
        console.log(JSON.stringify({ event: 'release_train_skipped', mode, skipped }))
      if (Object.values(result).some((n) => n > 0)) {
        console.log(JSON.stringify({ event: 'coordinate', mode, ...result }))
      }
      const evolution = evolveDeps({ db: deps.db, github: deps.github, api: deps.api }, deps.issues)
      for (const line of evolveLog(await evolve(evolution, mode), mode)) console.log(line)
    }),
  ),
})
