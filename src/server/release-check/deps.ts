import { appBotUserId, byFactory } from '../factory/issue-trust'
import { planDeps } from '../factory/plan-deps'
import { fetchIssue, listOpenIssues, listIssuesSince } from '../github/issues'
import { createIssuesApi } from '../github/issues-api'
import { actionDeps } from '../panel/deps'

import { runCanary } from './canary'
import type { RoundDeps } from './runner'
import { agentWith } from './session'
import { deployFromEnv, readRepositories, readServed, readSetup, stagingPreflight } from './staging'

/**
 * What release check reads from the environment. A round runs only when the address and the key are both set: a
 * machine key of scope `release_check` created on the staging panel (#1756).
 */
export type StagingEnv = { url: string; key: string; repositories: string[] }

export function stagingFromEnv(env: NodeJS.ProcessEnv): StagingEnv | undefined {
  const url = env.FACTORY_RELEASE_CHECK_STAGING_URL?.trim()
  const key = env.FACTORY_RELEASE_CHECK_STAGING_KEY?.trim()
  if (!url || !key) return undefined
  const repositories = (env.FACTORY_RELEASE_CHECK_REPOSITORIES ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => /^[\w.-]+\/[\w.-]+$/.test(name))
  return { url, key, repositories }
}

/**
 * What running a round needs, from the same environment a run reads: the App's token for the issues, and the
 * planner's agent and the sandbox provider for the passes. Throws when no staging is configured.
 */
export function roundDeps(env: NodeJS.ProcessEnv, roundId: number): RoundDeps {
  const staging = stagingFromEnv(env)
  if (!staging) {
    throw new Error(
      'FACTORY_RELEASE_CHECK_STAGING_URL and FACTORY_RELEASE_CHECK_STAGING_KEY are not both set, so no round can run',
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
          setup: () => readSetup({ url: staging.url, key: staging.key }),
          repositories: () => readRepositories({ url: staging.url, key: staging.key }),
          testRepositories: staging.repositories,
          canary: (repository) => runCanary(staging, repository, roundId),
        },
        round,
      ),
    agent: agentWith(
      { sandbox: plan.sandbox, harness: () => plan.harness([]), roundId },
      { url: staging.url, key: staging.key },
    ),
    botUserId: appBotUserId(env),
    issuesSince: async (repository, since) =>
      listIssuesSince(repository, since, await token(repository)),
    openIssues: async (repository) => listOpenIssues(repository, null, await token(repository)),
    // The test repositories, after a round ended: the issues its journeys opened, closed with the App's token.
    testIssuesSince: async (repository, since) =>
      listIssuesSince(repository, since, await token(repository)),
    closeIssue: async (repository, number) =>
      api.closeIssue(repository, await token(repository), number),
    contains: async (repository, descendant, ancestor) =>
      api.contains(repository, await token(repository), descendant, ancestor),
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
    readIssue: async (repo, number) => fetchIssue(repo, number, await token(repo)),
    updateIssue: async (repo, number, body) =>
      issues.updateIssueBody(repo, await token(repo), number, body),
    updateComment: async (repo, number, id, body) =>
      issues.updateIssueComment(repo, await token(repo), number, id, body),
    findComment: async (repository, number, marker, since) => {
      const comments = await api.listIssueComments(
        repository,
        await token(repository),
        number,
        since,
      )
      const matches = comments.filter((c) => c.body.trimEnd().endsWith(marker))
      if (!matches.length) return undefined
      // Release check opened the issue itself. Only edit a comment by the same App.
      const bot =
        appBotUserId(env) ??
        (await fetchIssue(repository, number, await token(repository))).authorId
      if (bot === undefined) throw new Error('Cannot identify the release check comment author')
      return matches.find((c) => byFactory(c.authorId, bot))
    },
    comment: async (repository, number, body) => {
      await api.commentOnIssue(repository, await token(repository), number, body)
    },
    reopenIssue: async (repository, number) =>
      issues.reopenIssue(repository, await token(repository), number),
  }
}
