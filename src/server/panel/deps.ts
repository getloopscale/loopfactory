import { modelReadinessJudge } from '../scheduler/judge'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { QueueClient } from 'loopzero/server/jobs'

import { getDb, getPool } from '../db'
import * as schema from '../db/schema'
import { AHEAD_OF_RUNS, jobBackend } from '../factory/job-backend'
import { githubAppFromEnv } from '../factory/deps'
import { harnessRegistry } from '../factory/harness-registry'
import { readRecipe } from '../factory/recipe'
import {
  inTransaction as inTransactionForAnswer,
  inTransactionForPlan,
  inTransactionForRun,
} from '../factory/resume-queue'
import { appBotUserId } from '../factory/issue-trust'
import { SNAPSHOT_TTL_MS } from '../factory/vercel-sandbox'
import { sandboxChoice, sandboxProviderFromEnv } from '../factory/sandbox-provider'
import { createGithubApp } from '../github/app'
import { fetchIssue, listIssuesSince } from '../github/issues'
import { createIssuesApi } from '../github/issues-api'
import { createGithubApi } from '../github/pulls'
import { traceBase, traceHeaders } from '../trace/contract'
import { looptraceMonitors } from '../trace/monitors'

import { ActionRefused, type ActionDeps } from './actions'
import type { ConversationDeps } from './conversation'
import { repositoryDoctor, type DoctorDeps } from './doctor'
import type { RunProofDeps, StartProofDeps } from './prove'
import type { BusinessDeps } from './business-board'
import type { WorkDeps } from './work'
import { readFileSync } from 'node:fs'

/** What a panel action needs, read when it runs, like the factory's own dependencies. */
export function actionDeps(env: NodeJS.ProcessEnv = process.env): ActionDeps {
  const required = (name: string) => {
    const value = env[name]
    if (!value) throw new Error(`${name} is not set`)
    return value
  }
  return {
    db: getDb(),
    github: createGithubApp({
      appId: required('GITHUB_APP_ID'),
      privateKey: readFileSync(required('GITHUB_APP_PRIVATE_KEY_PATH'), 'utf8'),
    }),
    api: createGithubApi(),
    inTransaction: inTransactionForRun,
    enqueueResume: async (input, key) => {
      await jobBackend().enqueue({
        name: 'resume-task',
        input,
        idempotencyKey: key,
        ...AHEAD_OF_RUNS,
      })
    },
    deleteSnapshot: async (snapshotId) => {
      await sandboxProviderFromEnv(env).deleteSnapshot?.(snapshotId)
    },
  }
}

/** What writing to an agent needs: the message and the `conversation` job that delivers it commit together. */
export function conversationDeps(): Omit<ConversationDeps, 'guide'> {
  return {
    db: getDb(),
    inTransaction: async (work) => {
      const client = await getPool().connect()
      try {
        return await drizzle(client, { schema }).transaction((tx) =>
          work(tx as never, async (input, key) => {
            await jobBackend().enqueueInTransaction(client, {
              name: 'conversation',
              input,
              idempotencyKey: key,
            })
          }),
        )
      } finally {
        client.release()
      }
    },
  }
}

/** The sandbox provider for the doctor to count slots with; a misconfigured one leaves the count out. */
function providerIfConfigured(env: NodeJS.ProcessEnv) {
  try {
    return { sandboxes: sandboxProviderFromEnv(env), provider: sandboxChoice(env) }
  } catch {
    return undefined
  }
}

/** What the doctor of a repository reads with, and repairs with. */
export function doctorDeps(env: NodeJS.ProcessEnv = process.env): DoctorDeps {
  return {
    db: getDb(),
    github: githubAppFromEnv(env),
    api: createGithubApi(),
    issues: createIssuesApi(),
    ...providerIfConfigured(env),
    ...monitorsIfConfigured(env),
  }
}

/**
 * LoopTrace's monitors, for the deliveries of the open watches' monitors (#1887), when tracing is configured. A base
 * outside the console contract leaves them out, so the item says what it could not read.
 */
function monitorsIfConfigured(env: NodeJS.ProcessEnv): Pick<DoctorDeps, 'monitors'> {
  let base: string | undefined
  try {
    base = traceBase(env)
  } catch {
    return {}
  }
  return base ? { monitors: looptraceMonitors(base, traceHeaders(env)) } : {}
}

/** What the repositories, jobs and plans pages need, read when they run. */
export function workDeps(env: NodeJS.ProcessEnv = process.env): WorkDeps {
  const slug = env.GITHUB_APP_SLUG
  return {
    db: getDb(),
    github: githubAppFromEnv(env),
    issues: createIssuesApi(),
    api: createGithubApi(),
    diagnose: (fullName) => repositoryDoctor(doctorDeps(env), fullName),
    installUrl: slug ? `https://github.com/apps/${slug}/installations/new` : undefined,
    agents: Object.keys(harnessRegistry(env)),
    inTransaction: inTransactionForPlan,
    recovery: { listIssuesSince, botUserId: appBotUserId(env) },
  }
}

/** What asking for a proof of checks needs: the row and its `prove-checks` job commit together. */
export function proofStartDeps(queue: QueueClient): StartProofDeps {
  return {
    db: getDb(),
    inTransaction: async (work) => {
      const client = await getPool().connect()
      try {
        return await drizzle(client, { schema }).transaction((tx) =>
          work(tx as never, async (job) => {
            await queue.enqueueInTransaction(client, 'prove-checks', job, {
              idempotencyKey: `prove-checks-${job.repository.toLowerCase()}-${job.at}`,
              ...AHEAD_OF_RUNS,
            })
          }),
        )
      } finally {
        client.release()
      }
    },
  }
}

/** What the `prove-checks` job runs with: the sandbox a run would get, and the doctor for afterwards. */
export function proofDeps(env: NodeJS.ProcessEnv = process.env): RunProofDeps {
  return {
    db: getDb(),
    github: githubAppFromEnv(env),
    api: createGithubApi(),
    sandbox: sandboxProviderFromEnv(env),
    provider: sandboxChoice(env),
    fetchRecipe: (repo, token) => readRecipe(repo, token),
    diagnose: (fullName) => repositoryDoctor(doctorDeps(env), fullName),
  }
}

/** A refused action is the person's to fix (409); anything else is a fault (it is rethrown). */
export function refusal(error: unknown): Response {
  if (error instanceof ActionRefused) {
    return Response.json({ error: 'refused', message: error.message }, { status: 409 })
  }
  throw error
}

/** An answer and its resume commit together, whether from the board or the task. */
export function answerDeps() {
  return { db: getDb(), inTransaction: inTransactionForAnswer, answerTtlMs: SNAPSHOT_TTL_MS }
}

/** What the business board writes with (#1193): the App's token of the repository, its issues and its comments. */
export function businessDeps(env: NodeJS.ProcessEnv = process.env): BusinessDeps {
  return {
    ...answerDeps(),
    planTransaction: inTransactionForPlan,
    judge: async (message) => modelReadinessJudge()(message),
    github: githubAppFromEnv(env),
    issues: createIssuesApi(),
    api: createGithubApi(),
    readIssue: fetchIssue,
    readLabels: async (repo, issueNumber, token) =>
      (await fetchIssue(repo, issueNumber, token)).labels,
    listIssuesSince: (repo, since, token) => listIssuesSince(repo, since, token),
    botUserId: appBotUserId(env),
  }
}
