import { z } from 'zod'

import type { FetchLike } from './app'
import { gated } from './rate-limit'
import { retryRead } from './retry-read'
import { trackerFor } from '../work-source/tracker'

export type Issue = {
  number: number
  title: string
  body: string
  labels: string[]
  /** Whether it is still open. A reader that does not say is taken as not knowing, never as closed. */
  state?: 'open' | 'closed'
  /** When a closed issue closed. */
  closedAt?: Date
  /** GitHub's `author_association` of the issue's author (`OWNER`, `NONE`, ...); a reader that does not say leaves it out. */
  authorAssociation?: string
  /** GitHub's numeric id of the issue's author, which tells the factory's own App from a login that looks like it. */
  authorId?: number
}

// An empty list permits integration. Missing or malformed labels must never mean the same thing.
const labelName = z.string().trim().min(1)
const githubLabels = z.array(z.object({ name: labelName }))
export const issueLabels = z.array(labelName)

/** Reads an issue with an installation token. Runs on the factory host, never in the sandbox. */
export async function fetchIssue(
  repo: string,
  number: number,
  token: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<Issue> {
  // A Linear task's item is read from Linear, through its own source.
  const tracked = await trackerFor(repo, number)
  if (tracked) {
    const item = await tracked.source.read(tracked.id)
    return { number, title: item.title, body: item.body, labels: item.labels, state: item.state }
  }
  // A read GitHub answers with a 5xx, or the network drops, is asked again with a pause.
  const response = await retryRead(
    () =>
      gated(fetchImpl)(`https://api.github.com/repos/${repo}/issues/${number}`, {
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          authorization: `Bearer ${token}`,
        },
      }),
    wait,
    true,
  )
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status} reading ${repo}#${number}`)
  }
  const data = (await response.json()) as {
    number: number
    title: string
    body: string | null
    labels?: unknown
    state?: string
    closed_at?: string | null
    author_association?: string
    user?: { id?: unknown } | null
  }
  const labels = githubLabels.safeParse(data.labels)
  if (!labels.success) throw new Error(`GitHub returned invalid labels for ${repo}#${number}`)
  return {
    number: data.number,
    title: data.title,
    body: data.body ?? '',
    labels: labels.data.map((l) => l.name),
    ...(data.state === 'open' || data.state === 'closed' ? { state: data.state } : {}),
    ...(data.closed_at ? { closedAt: new Date(data.closed_at) } : {}),
    ...(typeof data.author_association === 'string'
      ? { authorAssociation: data.author_association }
      : {}),
    ...(typeof data.user?.id === 'number' ? { authorId: data.user.id } : {}),
  }
}

/**
 * Whether a repository is private, read with an installation token (metadata, which the App always has).
 * Answers undefined when GitHub does not say, so the caller decides what an unread visibility means.
 */
export async function fetchRepositoryPrivate(
  repo: string,
  token: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<boolean | undefined> {
  const response = await retryRead(
    () =>
      gated(fetchImpl)(`https://api.github.com/repos/${repo}`, {
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          authorization: `Bearer ${token}`,
        },
      }),
    wait,
    true,
  )
  if (!response.ok) return undefined
  const data = (await response.json()) as { private?: unknown }
  return typeof data.private === 'boolean' ? data.private : undefined
}

type IssueData = {
  number: number
  title: string
  body: string | null
  labels?: { name: string }[]
  state?: string
  pull_request?: unknown
  user?: { id?: unknown } | null
}

const NEXT_PAGE = /<([^>]+)>;\s*rel="next"/

/**
 * The open issues of a repository that carry `label` (every open issue when it is null), every page of them, in one call per hundred issues
 * rather than one per issue. GitHub lists pull requests with issues; they are left out.
 */
export async function listOpenIssues(
  repo: string,
  label: string | null,
  token: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<Issue[]> {
  const issues: Issue[] = []
  let url: string | undefined =
    `https://api.github.com/repos/${repo}/issues?state=open${label === null ? '' : `&labels=${encodeURIComponent(label)}`}&per_page=100`
  while (url) {
    const page = url
    const response = await retryRead(
      () =>
        gated(fetchImpl)(page, {
          headers: {
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            authorization: `Bearer ${token}`,
          },
        }),
      wait,
      true,
    )
    if (!response.ok) {
      throw new Error(
        `GitHub answered ${response.status} listing the open issues of ${repo}${label === null ? '' : ` labelled ${label}`}`,
      )
    }
    for (const data of (await response.json()) as IssueData[]) {
      if (data.pull_request) continue
      issues.push({
        number: data.number,
        title: data.title,
        body: data.body ?? '',
        labels: (data.labels ?? []).map((l) => l.name),
        state: 'open',
      })
    }
    url = NEXT_PAGE.exec(response.headers.get('link') ?? '')?.[1]
  }
  return issues
}

/** An issue `listIssuesSince` read, with when it was opened. */
export type ListedIssue = Issue & { createdAt: Date }

/**
 * Every issue of a repository updated since `since`, open or closed, whatever its labels, every page of them.
 * GitHub lists pull requests with issues; they are left out.
 */
export async function listIssuesSince(
  repo: string,
  since: Date,
  token: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<ListedIssue[]> {
  const issues: ListedIssue[] = []
  let url: string | undefined =
    `https://api.github.com/repos/${repo}/issues?state=all&since=${encodeURIComponent(since.toISOString())}&per_page=100`
  while (url) {
    const page = url
    const response = await retryRead(
      () =>
        gated(fetchImpl)(page, {
          headers: {
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            authorization: `Bearer ${token}`,
          },
        }),
      wait,
      true,
    )
    if (!response.ok)
      throw new Error(`GitHub answered ${response.status} listing the issues of ${repo}`)
    for (const data of (await response.json()) as (IssueData & { created_at?: string })[]) {
      if (data.pull_request) continue
      issues.push({
        number: data.number,
        title: data.title,
        body: data.body ?? '',
        labels: (data.labels ?? []).map((l) => l.name),
        state: data.state === 'closed' ? 'closed' : 'open',
        createdAt: new Date(data.created_at ?? 0),
        ...(typeof data.user?.id === 'number' ? { authorId: data.user.id } : {}),
      })
    }
    url = NEXT_PAGE.exec(response.headers.get('link') ?? '')?.[1]
  }
  return issues
}
