import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { runTurn, type TurnDeps } from '../code/turn'
import {
  appendEvent,
  claimTurn,
  endTurn,
  failStoppedTurn,
  moveSession,
  saveAgentSession,
  stopRequested,
  touchSession,
  unansweredMessage,
} from '../code/store'
import { codeMaxSandboxes, underCapLock } from '../code/slots'
import { workspaceStore } from '../code/workspace'
import { getDb } from '../db'
import { factoryDeps } from '../factory/deps'
import { harnessRegistry } from '../factory/harness-registry'
import { jobBackend } from '../factory/job-backend'
import { deliveredJob } from '../factory/job-holder'
import {
  GUARDED_ATTEMPTS,
  logStopped,
  redelivered,
  WORKER_STOPPED,
} from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'
import {
  deferJobAfterRefusal,
  deferJobWhilePaused,
  pauseOnRefusal,
} from '../factory/provider-pause-store'
import { withOwnCost } from '../factory/session-cost'
import { effectiveEnv } from '../factory/settings'
import { recordPass } from '../trace/record'

/** How long a job waits in the queue while another turn of the session runs. */
const BUSY_WAIT_SECONDS = 20

export default defineJob('code-turn', {
  input: z.object({ sessionId: z.string().min(1) }),
  // A turn spends the agent's budget, so like `run-task` it does not retry on its own.
  maxAttempts: GUARDED_ATTEMPTS,
  async handler({ input, signal, extendLease, attempt }) {
    const jobId = await deliveredJob(getDb(), 'code-turn', input, attempt)
    // The worker that ran this turn stopped: the turn fails with that reason instead of the message running twice.
    // Only the turn this job claimed: one that another job holds goes on.
    if (redelivered(attempt)) {
      const failed = await failStoppedTurn(input.sessionId, WORKER_STOPPED, jobId)
      logStopped('code-turn', attempt, { sessionId: input.sessionId }, { failed })
      return
    }
    const job = { name: 'code-turn', input, taskId: input.sessionId }
    // While the sandbox provider refuses for credit, the message waits in the queue instead of failing the session.
    if (await deferJobWhilePaused(job)) return
    const env = await effectiveEnv(getDb())
    const run = factoryDeps(env)
    const registry = harnessRegistry(env)
    const deps: TurnDeps = {
      store: {
        claim: (sessionId) => claimTurn(sessionId, new Date(), jobId),
        append: appendEvent,
        move: moveSession,
        end: endTurn,
        stopRequested,
        pending: (id) => unansweredMessage(id),
        saveAgentSession,
      },
      workspace: {
        sandbox: run.sandbox,
        github: { installationToken: (repository) => run.github.installationToken(repository) },
        knowledge: run.knowledge,
        store: workspaceStore(getDb()),
      },
      harnessFor(session) {
        const build = registry[session.harness]
        if (!build) throw new Error(`unknown agent "${session.harness}"`)
        return build(session.model ? { model: session.model } : undefined)
      },
      // The turn resumes the agent session, whose running total Claude Code reports: the row keeps what the turn cost.
      record: async (values) => recordPass(getDb(), await withOwnCost(getDb(), values)),
      onRefusal: (error) => pauseOnRefusal(getDb(), error),
      codeCap: codeMaxSandboxes(env),
      underCapLock: (work) => underCapLock(getDb(), work),
      keepWorkspace: true,
      signal,
    }
    const result = await withLeaseHeartbeat(
      async (seconds) => {
        await extendLease(seconds)
        await touchSession(input.sessionId)
      },
      () => runTurn(deps, input.sessionId),
    )
    if (result.status === 'busy' || result.status === 'capped') {
      // Another turn of the session writes, or the code workspaces are all up: this one queues itself again.
      await jobBackend().enqueue({
        name: 'code-turn',
        input,
        idempotencyKey: `code-turn-${input.sessionId}-${result.status}-${Math.floor(Date.now() / (BUSY_WAIT_SECONDS * 1000))}`,
        delaySeconds: BUSY_WAIT_SECONDS,
      })
    } else if (result.status === 'deferred') {
      await deferJobAfterRefusal(job)
    }
    console.log(JSON.stringify({ event: 'code_turn', sessionId: input.sessionId, ...result }))
  },
})
