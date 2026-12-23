import { appBotUserId, byFactory } from '../factory/issue-trust'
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
export function roundDeps(env: NodeJS.ProcessEnv, roundId: number): RoundDeps {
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
    preflight: (round) =>
      stagingPreflight(
        {
          deploy: deployFromEnv(env),
          served: () => readServed(staging.url),
          setup: () => readSetup({ url: staging.url, token: staging.token }),
          repositories: () => readRepositories({ url: staging.url, token: staging.token }),
          testRepositories: staging.repositories,
        },
        round,
      ),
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
    hasComment: async (repository, number, marker, since) => {
      const comments = await api.listIssueComments(
        repository,
        await token(repository),
        number,
        since,
      )
      const bot = appBotUserId(env)
      return comments.some(
        (c) =>
          (bot === undefined ? c.authorType === 'Bot' : byFactory(c.authorId, bot)) &&
          c.body.trimEnd().endsWith(marker),
      )
    },
    comment: async (repository, number, body) => {
      await api.commentOnIssue(repository, await token(repository), number, body)
    },
    reopenIssue: async (repository, number) =>
      issues.reopenIssue(repository, await token(repository), number),
  }
}
