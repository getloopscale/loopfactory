import { defineCron } from 'loopzero/server/cron'

import { getPool } from '../db'
import { ownRepository } from '../evals/cases'
import { mainProcessOnly } from '../factory/worker-only'
import { githubPass } from '../github/budget-pass'
import { fetchIssue } from '../github/issues'
import { createIssuesApi } from '../github/issues-api'
import { actionDeps } from '../panel/deps'
import { scorePasses, type ScoringDeps } from '../scoring/apply'
import { modelScorerJudges } from '../scoring/judge'
import { modelOf, rateOf } from '../scoring/settings'
import { readSettings } from '../scoring/settings-store'
import { loopTraceJudges } from '../trace/evaluators'
import { settleOutcomes } from '../trace/outcome-store'
import { tagRevertedConfigurations } from '../trace/tags-store'

/**
 * The self-improvement pass, every ten minutes (`scoring/`, #1098, #1100, #1101): judges read a sample of the
 * agent passes that finished, and the passes of a period the owner asked to judge, a few verdicts a pass
 * (`PER_PASS`), and when the failures of one scorer and role are due a proposal is recorded. The mode, and each
 * scorer's sample and model, are what the owner saved on the page, or `FACTORY_SELF_IMPROVEMENT_MODE`,
 * `FACTORY_SCORER_SAMPLE` and `FACTORY_SCORER_MODEL` for what nobody saved. An hourly schedule lost a whole
 * hour to one skipped tick; this one loses ten minutes. In `trial`, the default, the judges run and no issue is filed. In `auto`
 * the proposal is an issue on the factory's own repository, only for a scorer whose judge a person's labels
 * calibrated (#1235) and, with tracing on, whose calibration in LoopTrace against the outcome of each pass is within
 * its limits too (#1670); the calibration runs the owner asked for, or a change of a judge queued, are judged first.
 * It opens no pull request and merges nothing. Each pass first sends the outcomes of tasks to Looptrace
 * (`trace/outcome-store.ts`).
 */
const LOCK = 'self-improvement-pass'

export default defineCron('self-improve', {
  schedule: '3-59/10 * * * *',
  concurrency: 'forbid',
  handler: mainProcessOnly(
    githubPass('self-improve', async () => {
      // Each task's outcome reaches Looptrace as an evaluation on its passes (#1663), whatever the mode: it is
      // the ground truth the judges are calibrated against. Sent once per pass and outcome; a failure is logged.
      try {
        const sent = await settleOutcomes(actionDeps().db)
        if (sent.queued > 0) console.log(JSON.stringify({ event: 'trace_outcomes', ...sent }))
      } catch (error) {
        console.error(JSON.stringify({ event: 'trace_outcomes_failed', error: String(error) }))
      }
      // Every pass that ran under a configuration a configuration watch reverted is tagged `reverted` (#1891).
      try {
        const tagged = await tagRevertedConfigurations(actionDeps().db)
        if (tagged.length > 0)
          console.log(JSON.stringify({ event: 'trace_reverted_tags', queued: tagged.length }))
      } catch (error) {
        console.error(JSON.stringify({ event: 'trace_reverted_tags_failed', error: String(error) }))
      }
      let deps: ScoringDeps
      let mode: Awaited<ReturnType<typeof readSettings>>['mode']
      try {
        const { db, github, api } = actionDeps()
        const settings = await readSettings(db)
        mode = settings.mode
        if (mode === 'off') return
        const issues = createIssuesApi()
        const token = async (repository: string) =>
          (await github.installationToken(repository)).token
        const model = modelOf(settings, process.env)
        deps = {
          db,
          rate: rateOf(settings),
          judge: modelScorerJudges(model),
          modelOf: model,
          falsePassMax: settings.falsePassMax,
          // Each verdict goes to LoopTrace, and each judge is calibrated there against the outcome (#1670).
          looptrace: loopTraceJudges(),
          repository: ownRepository(),
          readIssue: async (repository, number) =>
            fetchIssue(repository, number, await token(repository)),
          // The change a builder pass pushed, for its task-compliance judge (#2041).
          readChange: async (repository, from, sha) =>
            api.comparedChange(repository, await token(repository), from, sha),
          issueState: async (repository, number) => {
            const { state } = await fetchIssue(repository, number, await token(repository))
            if (!state) throw new Error(`${repository}#${number}: the issue's state was not read`)
            return state
          },
          ensureLabels: async (repository, labels) => {
            const t = await token(repository)
            for (const label of labels) await issues.ensureLabel(repository, t, label)
          },
          openIssue: async (repository, issue) =>
            issues.createIssue(repository, await token(repository), issue),
        }
      } catch (error) {
        console.error(
          JSON.stringify({ event: 'self_improve_not_configured', error: String(error) }),
        )
        return
      }
      // One pass at a time on any process, on a lock of its own: no other cron waits for a judge.
      const client = await getPool().connect()
      try {
        const taken = await client.query<{ taken: boolean }>(
          'select pg_try_advisory_lock(hashtext($1)) as taken',
          [LOCK],
        )
        if (!taken.rows[0]?.taken) return
        try {
          const result = await scorePasses(deps, mode)
          console.log(JSON.stringify({ event: 'self_improve', mode, ...result }))
        } finally {
          await client.query('select pg_advisory_unlock(hashtext($1))', [LOCK])
        }
      } finally {
        client.release()
      }
    }),
  ),
})
