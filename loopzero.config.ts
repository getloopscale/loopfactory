import { config } from 'loopzero'

import { storageFromEnv } from './src/server/db/config'
import { JOB_SHUTDOWN_WAIT_MS } from './src/server/factory/drain'
import { jobBackend } from './src/server/factory/job-backend'
import { LOCK_SECONDS } from './src/server/factory/lease'
import { isServerOnly, isWorkerOnly, mainProcessCronLock } from './src/server/factory/worker-only'

import { activateClient, BUILD_DIR, STAGE_DIR } from './src/server/ops/client-assets'
import { retiredCredentials } from './src/server/panel/retired-credentials'
import { traceBase, traceDeleteKeyCheck } from './src/server/trace/contract'
import { trustCheck, trustDeleteKeyCheck } from './src/server/trust/contract'

if (process.argv[2] === 'start' && !isWorkerOnly()) activateClient()

// A LoopTrace base outside the LoopScale Console contract stops the factory here, before it serves or runs a job.
traceBase()
// So does a LoopTrace delete key that is not a console key (#1925); an unset one only stops each DELETE.
traceDeleteKeyCheck()
// A trust base outside the console contract, or a trust key that is not a console key, stops it too (#1955).
trustCheck()
// So does a trust delete key that is not a console key (#1958); an unset one only stops the validator sync's deletes.
trustDeleteKeyCheck()
// The shared panel token is gone (#1756): its staging variables stop the factory here, naming the key to set.
retiredCredentials()

/**
 * The project has two surfaces, and one of them is the whole backend.
 *
 * `src/app` is the interface. `src/server` is everything that only runs on the server — and agents
 * are part of that, not a third surface beside it. An agent shares this project's context, auth,
 * services and infrastructure with every controller and route; a layout that puts `agents/` beside
 * `server/` suggests two backends and invites both to grow their own copy of all four.
 *
 * The paths are declared rather than inherited. The defaults are still the flat layout
 * (`app`, `server`, `agents`), so a project that says nothing keeps working exactly as before —
 * writing them down is what lets this scaffold move without waiting for a major, and what stops a
 * future default change from silently relocating anyone's code.
 */
export default config()
  // LoopZero clears distDir before it calls Vite. Keep that cleanup away from the live client. `loopzero start`
  // reads its default directory whatever this says, so `publishBuild` moves the staged build there.
  .distDir(process.env.FACTORY_STAGE_BUILD === '1' ? STAGE_DIR : BUILD_DIR)
  .appDir('src/app')
  .serverDir('src/server')
  .agentsDir('src/server/agents')
  // The panel has a theme of its own (`src/app/theme.ts`). LoopZero's automatic provider knows only the
  // built-in themes and writes them over any other, so the layout mounts the provider and the styles itself.
  .set({ storage: storageFromEnv(), jobs: jobsFromEnv(), cron: cronFromEnv(), ui: false })
  // LoopZero can continue an assistant's turn that a restart cut, in any process that shares the checkout, a
  // worker-only one included. The panel has no way to show that answer, so it would only spend model credit.
  .set({ agents: { maxRegistries: 100, durableTurns: false } })
  .build()

/**
 * Persistent jobs on the same Postgres pool. `loopzero start` creates the table, leases jobs and
 * runs them in this process. The worker runs the leases of a tick one after another, so one job per
 * tick. The lock is short (two minutes) and the `run-task` job extends it while a run is alive
 * (`ctx.extendLease`), so a worker that crashes frees its job in minutes, not after the longest
 * possible run.
 *
 * Without `DATABASE_URL` there is no backend, and the server still starts and reports not ready.
 */
function jobsFromEnv(): LoopZeroConfigJobs | undefined {
  if (!storageFromEnv()) return undefined
  // A preview of the panel must not take jobs from the queue the factory is working through.
  if (process.env.FACTORY_JOBS === 'off') return undefined
  return {
    backend: jobBackend(),
    worker: {
      // The main process of the service only serves and runs the crons; the workers run the jobs.
      enabled: !isServerOnly(),
      pollIntervalMs: 2_000,
      batchSize: 1,
      // More runs at once means more processes (see worker-only.ts), never more jobs in one.
      concurrency: 1,
      lockSeconds: LOCK_SECONDS,
      // A restart lets the run in progress finish instead of cutting it (see drain.ts).
      shutdownTimeoutMs: JOB_SHUTDOWN_WAIT_MS,
    },
  }
}
/**
 * Each cron tick runs once, in the main process. Without this, a worker-only process could take the tick
 * from the shared lock and skip it (see mainProcessCronLock), and the crons ran in about half the minutes.
 */
function cronFromEnv() {
  // Without the job backend, the framework has no lock to give; it was the same before this lock.
  if (!jobsFromEnv()) return undefined
  return { lock: mainProcessCronLock(jobBackend().cronLock()) }
}

type LoopZeroConfigJobs = NonNullable<Parameters<ReturnType<typeof config>['set']>[0]['jobs']>
