import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { readBuildCommit } from '../factory/build-identity'
import { readServed, type Served } from '../release-check/staging'
import { HEALTH_WAIT_MS, productionEnv, productionHealthUrl } from '../self-deploy/deploy'

import { pruneClientAssets } from './client-assets'

function prune(root: string) {
  try {
    pruneClientAssets(root)
  } catch (error) {
    console.warn('Could not prune old panel assets', error)
  }
}

// Type=simple returns from restart before LoopZero has opened its port.
export async function restartLocal(options: {
  root: string
  restart: () => void
  served: (url: string) => Promise<Served>
  commit: string | null
  waitMs: number
}) {
  const { commit, root, restart, served, waitMs } = options
  // The unit sets PORT itself before loading .env.local, independently of the caller's shell.
  const url = productionHealthUrl(productionEnv(root, { ...process.env, PORT: '3000' }))
  restart()
  if (!commit) throw new Error('Cannot verify startup without a build commit')
  const deadline = Date.now() + waitMs
  for (;;) {
    const answer = await served(url)
    if ('commit' in answer && answer.commit === commit) return prune(root)
    if (Date.now() >= deadline) {
      const reason = 'error' in answer ? answer.error : 'served commit ' + answer.commit
      throw new Error(`Panel startup failed for ${commit}: ${reason}`)
    }
    await sleep(2_000)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--local') {
    await restartLocal({
      root: process.cwd(),
      restart: () =>
        execFileSync('systemctl', ['--user', 'restart', 'loopfactory.service'], {
          stdio: 'inherit',
        }),
      served: readServed,
      commit: readBuildCommit(),
      waitMs: HEALTH_WAIT_MS,
    })
  } else pruneClientAssets()
}
