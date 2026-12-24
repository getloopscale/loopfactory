import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { fetchIssue } from '../../../github/issues'
import { createGithubApi } from '../../../github/pulls'
import { refusal, workDeps } from '../../../panel/deps'
import { ownerOnly } from '../../../panel/policy'
import { enabledRepository } from '../../../panel/work'

/** The browser displays this text directly. It must never become an assistant tool result. */
export const GET = route()
  .policy(ownerOnly)
  .query(
    z.object({
      repository: z.string().trim().min(1).max(200),
      issueNumber: z.coerce.number().int().positive(),
    }),
  )
  .handler(async ({ query: { repository, issueNumber } }) => {
    try {
      const deps = workDeps()
      const { fullName } = await enabledRepository(deps, repository)
      const { token } = await deps.github.installationToken(fullName)
      const { title, body, labels } = await fetchIssue(fullName, issueNumber, token)
      const comments = await createGithubApi().listIssueComments(
        fullName,
        token,
        issueNumber,
        new Date(0),
      )
      return {
        repository: fullName,
        issueNumber,
        title,
        body,
        labels,
        comments: comments.map(({ author, body }) => ({ author, body })),
      }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
