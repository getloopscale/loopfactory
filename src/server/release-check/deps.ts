import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { readDatabaseUrl } from '../db/config'
import { planDeps } from '../factory/plan-deps'
import { fetchIssue } from '../github/issues'
import { createIssuesApi } from '../github/issues-api'
import { actionDeps } from '../panel/deps'

import type { RoundDeps } from './runner'
import { agentWith } from './session'
import { deployFromEnv, readRepositories, readServed, readSetup, stagingPreflight } from './staging'

/** What release check reads from the environment. A round runs only when the address and the token are both set. */
export type StagingEnv = { url: string; token: string; repositories: string[] }

export function stagingFromEnv(env: NodeJS.ProcessEnv): StagingEnv | undefined {
  const url = env.FACTORY_RELEASE_CHECK_STAGING_URL?.trim()
  const token = env.FACTORY_RELEASE_CHECK_STAGING_TOKEN?.trim()
  if (!url || !token) return undefined
  const repositories = (env.FACTORY_RELEASE_CHECK_REPOSITORIES ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => /^[\w.-]+\/[\w.-]+$/.test(name))
  return { url, token, repositories }
}

/**
 * What running a round needs, from the same environment a run reads: the App's token for the issues, and the
 * planner's agent and the sandbox provider for the passes. Throws when no staging is configured.
 */
export function roundDeps(env: NodeJS.ProcessEnv, roundId: number, resuming = false): RoundDeps {
  const staging = stagingFromEnv(env)
  if (!staging) {
    throw new Error(
      'FACTORY_RELEASE_CHECK_STAGING_URL and FACTORY_RELEASE_CHECK_STAGING_TOKEN are not both set, so no round can run',
    )
  }
  const { db, github, api } = actionDeps(env)
  const issues = createIssuesApi()
  const plan = planDeps(env)
  const token = async (repository: string) => (await github.installationToken(repository)).token
  return {
    db,
    staging: { url: staging.url, repositories: staging.repositories },
    preflight: async (round) => {
      const served = resuming ? await readServed(staging.url) : undefined
      const ready = served && 'commit' in served && served.commit === round.sha
      return stagingPreflight(
        {
          deploy: ready ? undefined : deployFromEnv(env),
          served: () => readServed(staging.url),
          setup: () => readSetup({ url: staging.url, token: staging.token }),
          repositories: () => readRepositories({ url: staging.url, token: staging.token }),
          testRepositories: staging.repositories,
        },
        round,
      )
    },
    agent: agentWith(
      { sandbox: plan.sandbox, harness: () => plan.harness([]), roundId },
      { url: staging.url, token: staging.token },
    ),
    issueClosed: async (repository, number) => {
      const issue = await fetchIssue(repository, number, await token(repository))
      if (!issue.state) throw new Error(`${repository}#${number} did not say whether it is open`)
      return issue.state === 'closed'
    },
    ensureLabels: async (repository, labels) => {
      const t = await token(repository)
      for (const label of labels) await issues.ensureLabel(repository, t, label)
    },
    openIssue: async (repository, issue) =>
      issues.createIssue(repository, await token(repository), issue),
    comment: async (repository, number, body) => {
      await api.commentOnIssue(repository, await token(repository), number, body)
    },
    reopenIssue: async (repository, number) =>
      issues.reopenIssue(repository, await token(repository), number),
  }
}

/** The gate owns a separate staging instance. A resumed round may redeploy its own tag at any time. */
export function gateTarget(env: NodeJS.ProcessEnv): {
  access: { url: string; token: string }
  env: NodeJS.ProcessEnv
} {
  const dir = env.FACTORY_GATE_DIR?.trim()
  const token = env.FACTORY_GATE_TOKEN?.trim()
  const url = env.FACTORY_GATE_URL?.trim()
  const service = env.FACTORY_GATE_SERVICE?.trim() || 'aifactory-gate.service'
  if (!dir || !token || !url)
    throw new Error('configure FACTORY_GATE_DIR, FACTORY_GATE_TOKEN and FACTORY_GATE_URL')
  const origin = new URL(url)
  if (
    origin.protocol !== 'https:' ||
    origin.username ||
    origin.password ||
    !/^aifactory-gate(\.service)?$/.test(service)
  )
    throw new Error('invalid gate service or HTTPS address')
  const other = env.FACTORY_RELEASE_CHECK_STAGING_DIR?.trim()
  const otherUrl = env.FACTORY_RELEASE_CHECK_STAGING_URL?.trim()
  const database = (root: string) =>
    readDatabaseUrl(parseEnv(readFileSync(join(root, '.env.local'), 'utf8')))
  const identity = (value: string) => {
    const db = new URL(value)
    return [db.hostname.replace(/^localhost$/, '127.0.0.1'), db.port || '5432', db.pathname].join(
      '/',
    )
  }
  const db = identity(database(dir))
  if (
    !env.DATABASE_URL ||
    identity(env.DATABASE_URL) === db ||
    (other && (realpathSync(dir) === realpathSync(other) || identity(database(other)) === db)) ||
    (otherUrl && new URL(otherUrl).hostname === origin.hostname) ||
    env.FACTORY_RELEASE_CHECK_STAGING_SERVICE?.trim().replace(/\.service$/, '') === 'aifactory-gate'
  )
    throw new Error('gate requires its own staging checkout, database, host and service')
  return {
    access: { url: origin.origin, token },
    env: {
      ...env,
      FACTORY_RELEASE_CHECK_STAGING_DIR: dir,
      FACTORY_RELEASE_CHECK_STAGING_SERVICE: service,
    },
  }
}
