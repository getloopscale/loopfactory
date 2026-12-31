import type { FetchLike, GithubApp } from './app'
import { gated } from './rate-limit'

export type NewIssue = {
  title: string
  body: string
  labels?: string[]
  milestone?: number
}

export type CreatedIssue = { number: number; url: string }

/** What the panel writes to GitHub: issues, the labels they carry and the milestone that gathers them. */
export type IssuesApi = {
  createIssue(repo: string, token: string, issue: NewIssue): Promise<CreatedIssue>
  /** Makes sure a label exists. One that is already there is left as it is. */
  ensureLabel(
    repo: string,
    token: string,
    label: { name: string; color: string; description: string },
  ): Promise<void>
  createMilestone(
    repo: string,
    token: string,
    milestone: { title: string; description: string },
  ): Promise<number>
  addLabels(repo: string, token: string, issueNumber: number, labels: string[]): Promise<void>
  /** Takes a label off an issue. One the issue does not carry is not an error. */
  removeLabel(repo: string, token: string, issueNumber: number, label: string): Promise<void>
  /** Replaces the body of an issue with `body`. */
  updateIssueBody(repo: string, token: string, issueNumber: number, body: string): Promise<void>
  /** Opens a closed issue again. One that is open stays open. */
  reopenIssue(repo: string, token: string, issueNumber: number): Promise<void>
}

import { refuseTracked } from '../work-source/tracker'
import { guardOutput, type OutputGuard } from '../trust/guard'

/** Runs on the factory host with an installation token for one repository. */
export function createIssuesApi(
  plainFetch: FetchLike = (url, init) => fetch(url, init),
  // Every text it publishes passes the trust layer's guard first (#1956); the identity with the trust layer off.
  guard: OutputGuard = guardOutput,
): IssuesApi & {
  updateIssueComment(
    repo: string,
    token: string,
    issueNumber: number,
    commentId: string,
    body: string,
  ): Promise<void>
} {
  const fetchImpl = gated(plainFetch)
  const call = (repo: string, token: string, path: string, body: unknown, method = 'POST') =>
    fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
      method,
      body: JSON.stringify(body),
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
    })

  async function expect(response: Response, action: string, statuses: number[]) {
    if (!statuses.includes(response.status)) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`GitHub answered ${response.status} ${action}: ${detail}`)
    }
    return response
  }

  return {
    async createIssue(repo, token, issue) {
      const title = await guard(issue.title)
      const body = await guard(issue.body)
      const response = await expect(
        await call(repo, token, '/issues', { ...issue, title, body }),
        `creating an issue on ${repo}`,
        [201],
      )
      const created = (await response.json()) as { number: number; html_url: string }
      return { number: created.number, url: created.html_url }
    },

    async ensureLabel(repo, token, label) {
      // 422 is "already exists": the label the owner may have colored already stays as it is.
      await expect(
        await call(repo, token, '/labels', label),
        `creating the ${label.name} label on ${repo}`,
        [201, 422],
      )
    },

    async createMilestone(repo, token, milestone) {
      const response = await expect(
        await call(repo, token, '/milestones', milestone),
        `creating a milestone on ${repo}`,
        [201],
      )
      return ((await response.json()) as { number: number }).number
    },

    async addLabels(repo, token, issueNumber, labels) {
      refuseTracked(repo, issueNumber, 'labelling')
      await expect(
        await call(repo, token, `/issues/${issueNumber}/labels`, { labels }),
        `labelling ${repo}#${issueNumber}`,
        [200],
      )
    },

    async removeLabel(repo, token, issueNumber, label) {
      refuseTracked(repo, issueNumber, 'labelling')
      // 404 is a label the issue does not carry, which is what was asked for.
      await expect(
        await call(
          repo,
          token,
          `/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
          undefined,
          'DELETE',
        ),
        `removing ${label} from ${repo}#${issueNumber}`,
        [200, 404],
      )
    },

    async updateIssueBody(repo, token, issueNumber, asked) {
      refuseTracked(repo, issueNumber, 'editing the body of')
      const body = await guard(asked)
      await expect(
        await call(repo, token, `/issues/${issueNumber}`, { body }, 'PATCH'),
        `updating the body of ${repo}#${issueNumber}`,
        [200],
      )
    },

    async updateIssueComment(repo, token, issueNumber, commentId, asked) {
      refuseTracked(repo, issueNumber, 'editing a comment on')
      if (!/^\d+$/.test(commentId)) throw new Error('Expected a numeric GitHub comment ID')
      const body = await guard(asked)
      await expect(
        await call(repo, token, `/issues/comments/${commentId}`, { body }, 'PATCH'),
        `updating a comment on ${repo}#${issueNumber}`,
        [200],
      )
    },

    async reopenIssue(repo, token, issueNumber) {
      refuseTracked(repo, issueNumber, 'reopening')
      await expect(
        await call(repo, token, `/issues/${issueNumber}`, { state: 'open' }, 'PATCH'),
        `reopening ${repo}#${issueNumber}`,
        [200],
      )
    },
  }
}

/**
 * Opens an issue as the App, with a token scoped to the repository the issue goes to. What the factory
 * files on its own (a metric out of its band, a failure that repeats) goes through here.
 */
export function issueOpener(
  github: Pick<GithubApp, 'installationToken'>,
  issues: Pick<IssuesApi, 'createIssue'>,
): (repository: string, issue: NewIssue) => Promise<CreatedIssue> {
  return async (repository, issue) => {
    const { token } = await github.installationToken(repository)
    return issues.createIssue(repository, token, issue)
  }
}
