import { route } from 'loopzero/server/define'

import { getDb } from '../../../db'
import { ownRepository } from '../../../evals/cases'
import { integrationBranch } from '../../../factory/branches'
import { githubAppFromEnv } from '../../../factory/deps'
import { errorMessage } from '../../../factory/error-message'
import { loadRepoConfig } from '../../../factory/repo-config'
import { createGithubApi } from '../../../github/pulls'
import { ownerOnly } from '../../../panel/policy'
import {
  openScorerDraft,
  pendingScorers,
  type ScorerDraftDeps,
} from '../../../panel/scorer-pull-request'
import { ScorerBaseChanged, ScorerForm, ScorerFormRefused } from '../../../scoring/scorer-draft'

const deps = (): ScorerDraftDeps => ({
  api: createGithubApi(),
  repository: ownRepository(),
  base: async () => integrationBranch(await loadRepoConfig(getDb(), ownRepository())),
  token: async () => (await githubAppFromEnv().installationToken(ownRepository())).token,
})

/**
 * What a refused scorer answers: the field and the reason in `error` (`labels.none_failing`), so the page can
 * point at the field; a base whose files moved, and GitHub refusing a write, with what was said.
 */
export function scorerRefusal(error: unknown): Response {
  if (error instanceof ScorerFormRefused) {
    const { field, reason } = error.refusal
    return Response.json({ error: `${field}.${reason}`, message: error.message }, { status: 400 })
  }
  if (error instanceof ScorerBaseChanged) {
    return Response.json({ error: 'base_changed', message: error.message }, { status: 409 })
  }
  return Response.json({ error: 'github', message: errorMessage(error) }, { status: 502 })
}

/** The scorers whose draft pull request waits for the owner's review. */
export const GET = route()
  .policy(ownerOnly)
  .handler(async () => {
    try {
      return { scorers: await pendingScorers(deps()) }
    } catch (error) {
      return scorerRefusal(error)
    }
  })
  .build()

/** Opens a scorer's draft pull request on the factory's repository, or answers the one already open. */
export const POST = route()
  .policy(ownerOnly)
  .body(ScorerForm)
  .handler(async ({ body }) => {
    try {
      return await openScorerDraft(deps(), body)
    } catch (error) {
      return scorerRefusal(error)
    }
  })
  .build()
