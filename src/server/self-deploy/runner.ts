// Run by the transient unit `launchDeploy` starts (#1188): `tsx runner.ts <plan file>`. Every module it needs is
// imported here, before the deploy moves the checkout under it. It writes the result file whatever happens; the
// `self-deploy` cron reads it on its next pass.
import { readFileSync } from 'node:fs'

import { DEPLOY_PLAN, productionEnv, realDeps, runDeploy } from './deploy'
import { writeResult } from './results'

const file = process.argv[2]
if (!file) {
  console.error('usage: runner.ts <plan file>')
  process.exit(2)
}
const plan = DEPLOY_PLAN.parse(JSON.parse(readFileSync(file, 'utf8')))
const env = productionEnv(plan.dir, process.env)
const result = await runDeploy(plan, realDeps(plan, env), env)
writeResult(plan.resultFile, result)
console.log(JSON.stringify({ event: 'self_deploy_ended', tag: plan.tag, ...result }))
process.exit(result.outcome === 'deployed' ? 0 : 1)
