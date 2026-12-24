import { eq, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { businessRequest, plan, planItem } from '../db/schema'
import type { ListedIssue } from '../github/issues'
import { RateLimited } from '../github/rate-limit'
import { byFactory } from './issue-trust'

/**
 * How long a claimed submission may wait for GitHub's answer before it counts as unconfirmed: longer than any call to
 * GitHub lasts, so a claim is never taken again while its call may still open the issue.
 */
export const CLAIM_WAIT_MS = 10 * 60_000
/** How far the clocks of the factory and GitHub may disagree, when an issue's opening is compared with a claim. */
export const CLOCK_SKEW_MS = 5 * 60_000

/**
 * Whether GitHub refused a write, so nothing was made: it answered 4xx, or the call was refused for the rate limit.
 * Anything else (a 5xx, a dropped connection, an answer that could not be read) may have made it.
 */
export function refusedByGithub(error: unknown): boolean {
  if (error instanceof RateLimited) return true
  return error instanceof Error && /^GitHub answered 4\d\d\b/.test(error.message)
}

export const requestMarker = (id: string) => `<!-- aifactory:request:${id} -->`

export function requestMarked(body: string, id: string) {
  const lines = body.trimEnd().split(/\r?\n/)
  return lines.at(-1) === requestMarker(id) && lines.indexOf(requestMarker(id)) === lines.length - 1
}

/** Keep the factory's reconciliation marker last, even after the issue has entered a run. */
export function appendToIssueBody(body: string, section: string) {
  const text = body.trimEnd()
  const marker = /(?:^|\n)(<!-- aifactory:(?:request|live-review):[\w:-]+ -->)$/.exec(text)
  const before = marker ? text.slice(0, marker.index).trimEnd() : text
  const updated = [before, section].filter(Boolean).join('\n\n')
  if (!marker) return updated
  return updated + (marker[1].startsWith('<!-- aifactory:live-review:') ? '\n\n' : '\n') + marker[1]
}

export type Recovery = {
  botUserId: number | undefined
  listIssuesSince: (repo: string, since: Date, token: string) => Promise<ListedIssue[]>
}

/** Both issue writers must account for the other's already-linked issues during reconciliation. */
export async function recoverIssue(
  db: Database,
  recovery: Recovery,
  repo: string,
  token: string,
  id: string,
  claimedAt: Date,
  createdAt = claimedAt,
): Promise<{ found: ListedIssue } | { unsure: string } | { none: true }> {
  const from = new Date(createdAt.getTime() - CLOCK_SKEW_MS)
  const ours = (await recovery.listIssuesSince(repo, from, token)).filter(
    (issue) => byFactory(issue.authorId, recovery.botUserId) && issue.createdAt >= from,
  )
  const marked = ours.filter((issue) => requestMarked(issue.body, id))
  if (marked.length > 1) return { unsure: 'More than one issue carries the same request marker' }
  if (marked.length === 1) return { found: marked[0] }
  const until = claimedAt.getTime() + CLAIM_WAIT_MS + CLOCK_SKEW_MS
  const known = new Set(
    (
      await db
        .select({ n: businessRequest.issueNumber })
        .from(businessRequest)
        .where(sql`lower(${businessRequest.repository}) = lower(${repo})`)
    ).map((row) => row.n),
  )
  const filed = await db
    .select({ n: planItem.issueNumber })
    .from(planItem)
    .innerJoin(plan, eq(plan.id, planItem.planId))
    .where(sql`lower(${plan.repository}) = lower(${repo})`)
  for (const item of filed) known.add(item.n)
  // Its title and body may both have been edited since: any issue the App opened while the claim was out that no
  // request records may be this one.
  const maybe = ours.find((issue) => issue.createdAt.getTime() <= until && !known.has(issue.number))
  if (maybe)
    return {
      unsure: `GitHub has #${maybe.number}, which may be this request without its mark: ask the owner`,
    }
  return { none: true }
}
