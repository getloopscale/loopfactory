import { defineCron } from 'loopzero/server/cron'

import { getDb } from '../db'
import { factoryDeps } from '../factory/deps'
import { supervise } from '../factory/supervise'
import { mainProcessOnly } from '../factory/worker-only'

/**
 * Checks the factory itself every five minutes: work that stopped moving, and things waiting for
 * something that is gone. It reports, deletes the snapshots nothing needs, and stops sandboxes whose owner is done.
 */
export default defineCron('supervise', {
  schedule: '*/5 * * * *',
  concurrency: 'forbid',
  // A worker-only process leaves the crons to the main one (see worker-only.ts).
  handler: mainProcessOnly(async () => {
    let deps
    try {
      deps = factoryDeps()
    } catch (error) {
      console.error(JSON.stringify({ event: 'supervise_not_configured', error: String(error) }))
      return
    }
    const provider = deps.sandbox
    const result = await supervise({
      db: getDb(),
      // A provider that cannot be asked leaves the snapshot check out, and nothing gets resolved by that.
      listSnapshots: provider.listSnapshots?.bind(provider),
      // A snapshot nothing needs past the grace period is deleted, when the provider can.
      deleteSnapshot: provider.deleteSnapshot?.bind(provider),
      listSandboxes: provider.listSandboxes?.bind(provider),
      killSandbox: provider.killSandbox?.bind(provider),
    })
    if (result.opened.length > 0 || result.resolved.length > 0 || result.reaped || result.deleted) {
      console.log(JSON.stringify({ event: 'supervise', ...result }))
    }
  }),
})
