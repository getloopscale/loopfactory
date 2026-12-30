import type { Rules } from '../../shared/repository-configuration'
import { matches } from './triggers'
import { z } from 'zod'

import { issueTextHash } from '../factory/issue-trust'

/** The label that asks the factory to take an issue. */
export const FACTORY_LABEL = 'factory'

const repositoryPayload = z.object({ full_name: z.string() })
const actorPayload = z.object({ login: z.string(), type: z.string().optional() })

const issuesPayload = z.object({
  action: z.string(),
  label: z.object({ name: z.string() }).optional(),
  issue: z.object({
    number: z.number().int(),
    title: z.string(),
    body: z.string().nullable().optional(),
    labels: z.array(z.object({ name: z.string() })).default([]),
  }),
  repository: repositoryPayload,
})

/** Who did it, in the events that are about an issue changing rather than about something written. */
const senderPayload = z.object({ sender: actorPayload })

const commentPayload = z.object({
  id: z.number().int(),
  user: actorPayload,
  author_association: z.string(),
  body: z.string().nullish(),
})

const pullRequestPayload = z.object({
  number: z.number().int(),
  head: z.object({ sha: z.string() }),
  merged_at: z.string().nullish(),
})

/** Whether the pull request was merged when this was written: GitHub sends `merged_at`, null while it is open. */
const mergedOf = (pr: { merged_at?: string | null } | undefined) => Boolean(pr?.merged_at)

/** Something somebody wrote, by whom, and what GitHub says that person is to the repository. */
type Written = {
  actorLogin: string
  actorAssociation: string
  /** An App or another bot wrote it: never a person's request. */
  actorIsBot: boolean
  /** What was written, trimmed; empty for a review that only approves. */
  text: string
}

/**
 * What a delivery that starts no task means, with what the next step needs to act on it and nothing
 * else: the payload stays in `ingress` for anything more.
 */
export type RoutedIntent =
  | ({
      kind: 'issue_comment_created'
      repository: string
      issueNumber: number
      commentId: number
    } & Written)
  | ({
      kind: 'pull_request_comment_created'
      repository: string
      pullRequestNumber: number
      /** The pull request was already merged: nothing written on it sends the work back (#1849). */
      pullRequestMerged: boolean
      commentId: number
    } & Written)
  | ({
      kind: 'pull_request_review_submitted'
      repository: string
      pullRequestNumber: number
      /** The pull request was already merged: nothing written on it sends the work back (#1849). */
      pullRequestMerged: boolean
      reviewId: number
      /** `approved`, `changes_requested` or `commented`, as the webhook names it (lower case). */
      reviewState: string
      headSha: string
    } & Written)
  | ({
      kind: 'pull_request_review_comment_created'
      repository: string
      pullRequestNumber: number
      /** The pull request was already merged: nothing written on it sends the work back (#1849). */
      pullRequestMerged: boolean
      commentId: number
      headSha: string
    } & Written)
  | {
      /** A pull request was opened, got a new head commit or left draft: the reviewer may read it. */
      kind: 'pull_request_to_review'
      repository: string
      pullNumber: number
      headSha: string
      /** The branch it targets, and the head's branch and repository (a fork is told apart by the latter). */
      baseRef: string
      headRef: string
      headRepository: string
      title: string
      body: string
      draft: boolean
      authorLogin: string
      authorAssociation: string
      authorIsBot: boolean
    }
  | { kind: 'check_suite_completed'; repository: string; headSha: string; conclusion: string }
  | {
      kind: 'check_run_completed'
      repository: string
      headSha: string
      checkName: string
      conclusion: string
    }
  | {
      kind: IssueChange
      repository: string
      issueNumber: number
      actorLogin: string
      removedLabel?: string
    }

type IssueChange = 'issue_unlabeled' | 'issue_closed' | 'issue_reopened'

export type RoutedCode = RoutedIntent['kind']

type Routed = { intent: RoutedIntent; reason: string }

const written = (by: {
  user: { login: string; type?: string }
  author_association: string
  body?: string | null
}): Written => ({
  actorLogin: by.user.login,
  actorAssociation: by.author_association,
  actorIsBot: by.user.type === 'Bot' || by.user.login.endsWith('[bot]'),
  text: (by.body ?? '').trim(),
})

/**
 * The deliveries that are not `issues` and still mean something: the action that counts, and the
 * schema that turns its payload into the intent. Any other action of the same event is ignored.
 */
const ROUTES = new Map<string, { actions: string[]; payload: z.ZodType<Routed> }>([
  [
    'issue_comment',
    {
      actions: ['created'],
      payload: z
        .object({
          // GitHub sends a comment on a pull request as an issue comment, and marks the issue.
          issue: z.object({
            number: z.number().int(),
            pull_request: z.object({ merged_at: z.string().nullish() }).passthrough().optional(),
          }),
          comment: commentPayload,
          repository: repositoryPayload,
        })
        .transform(({ issue, comment, repository }): Routed => {
          const common = {
            repository: repository.full_name,
            commentId: comment.id,
            ...written(comment),
          }
          return issue.pull_request === undefined
            ? {
                intent: { kind: 'issue_comment_created', issueNumber: issue.number, ...common },
                reason: `${comment.user.login} commented on issue #${issue.number}`,
              }
            : {
                intent: {
                  kind: 'pull_request_comment_created',
                  pullRequestNumber: issue.number,
                  pullRequestMerged: mergedOf(issue.pull_request),
                  ...common,
                },
                reason: `${comment.user.login} commented on pull request #${issue.number}`,
              }
        }),
    },
  ],
  [
    'pull_request_review',
    {
      actions: ['submitted'],
      payload: z
        .object({
          review: commentPayload.extend({ state: z.string().default('') }),
          pull_request: pullRequestPayload,
          repository: repositoryPayload,
        })
        .transform(({ review, pull_request, repository }): Routed => ({
          intent: {
            kind: 'pull_request_review_submitted',
            repository: repository.full_name,
            pullRequestNumber: pull_request.number,
            pullRequestMerged: mergedOf(pull_request),
            reviewId: review.id,
            reviewState: review.state.toLowerCase(),
            headSha: pull_request.head.sha,
            ...written(review),
          },
          reason: `${review.user.login} reviewed pull request #${pull_request.number}`,
        })),
    },
  ],
  [
    'pull_request_review_comment',
    {
      actions: ['created'],
      payload: z
        .object({
          comment: commentPayload,
          pull_request: pullRequestPayload,
          repository: repositoryPayload,
        })
        .transform(({ comment, pull_request, repository }): Routed => ({
          intent: {
            kind: 'pull_request_review_comment_created',
            repository: repository.full_name,
            pullRequestNumber: pull_request.number,
            pullRequestMerged: mergedOf(pull_request),
            commentId: comment.id,
            headSha: pull_request.head.sha,
            ...written(comment),
          },
          reason: `${comment.user.login} commented on the diff of pull request #${pull_request.number}`,
        })),
    },
  ],
  [
    'check_suite',
    {
      actions: ['completed'],
      payload: z
        .object({
          check_suite: z.object({ head_sha: z.string(), conclusion: z.string() }),
          repository: repositoryPayload,
        })
        .transform(({ check_suite, repository }): Routed => ({
          intent: {
            kind: 'check_suite_completed',
            repository: repository.full_name,
            headSha: check_suite.head_sha,
            conclusion: check_suite.conclusion,
          },
          reason: `a check suite on ${check_suite.head_sha} completed: ${check_suite.conclusion}`,
        })),
    },
  ],
  [
    'check_run',
    {
      actions: ['completed'],
      payload: z
        .object({
          check_run: z.object({ name: z.string(), head_sha: z.string(), conclusion: z.string() }),
          repository: repositoryPayload,
        })
        .transform(({ check_run, repository }): Routed => ({
          intent: {
            kind: 'check_run_completed',
            repository: repository.full_name,
            headSha: check_run.head_sha,
            checkName: check_run.name,
            conclusion: check_run.conclusion,
          },
          reason: `check "${check_run.name}" on ${check_run.head_sha} completed: ${check_run.conclusion}`,
        })),
    },
  ],
  [
    'pull_request',
    {
      actions: ['opened', 'synchronize', 'ready_for_review'],
      payload: z
        .object({
          number: z.number().int(),
          pull_request: z.object({
            title: z.string(),
            body: z.string().nullish(),
            draft: z.boolean().default(false),
            user: actorPayload,
            author_association: z.string(),
            head: z.object({
              sha: z.string(),
              ref: z.string(),
              // A fork that was deleted has no repository.
              repo: z.object({ full_name: z.string() }).nullable(),
            }),
            base: z.object({ ref: z.string() }),
          }),
          repository: repositoryPayload,
        })
        .transform(({ number, pull_request: pr, repository }): Routed => ({
          intent: {
            kind: 'pull_request_to_review',
            repository: repository.full_name,
            pullNumber: number,
            headSha: pr.head.sha,
            baseRef: pr.base.ref,
            headRef: pr.head.ref,
            headRepository: pr.head.repo?.full_name ?? '',
            title: pr.title,
            body: pr.body ?? '',
            draft: pr.draft,
            authorLogin: pr.user.login,
            authorAssociation: pr.author_association,
            authorIsBot: pr.user.type === 'Bot' || pr.user.login.endsWith('[bot]'),
          },
          reason: `pull request #${number} of ${pr.user.login} is at ${pr.head.sha}`,
        })),
    },
  ],
])

/** What happened to an issue that may stop its run or bring it back, by the action GitHub names. */
const ISSUE_CHANGES = new Map<string, { kind: IssueChange; what: string }>([
  ['unlabeled', { kind: 'issue_unlabeled', what: `lost the "${FACTORY_LABEL}" label` }],
  ['closed', { kind: 'issue_closed', what: 'was closed' }],
  ['reopened', { kind: 'issue_reopened', what: 'was reopened' }],
])

/** Every event the factory reads, which is what the GitHub App has to subscribe to. */
export const ROUTED_EVENTS: readonly string[] = ['issues', ...ROUTES.keys()]

/** The events the factory reads that are not among the ones the App subscribes to. */
export const missingRoutedEvents = (subscribed: string[]): string[] =>
  ROUTED_EVENTS.filter((event) => !subscribed.includes(event))

export type IngressDecision =
  | {
      accept: true
      code: 'issue_labeled'
      reason: string
      repository: string
      issueNumber: number
      issueTitle: string
      /** The hash of the title and body the delivery carries: what was labelled (`issueTextHash`, #843). */
      issueTextHash: string
      /** Who added the label or opened the issue, when the delivery names a sender. */
      actorLogin: string | null
    }
  | { accept: false; code: RoutedCode; reason: string; repository: string; intent: RoutedIntent }
  | { accept: false; code: IgnoreCode; reason: string; repository: string | null }

export type IgnoreCode =
  | 'event_not_issues'
  | 'payload_invalid'
  | 'action_not_relevant'
  | 'label_not_factory'
  | 'repository_disabled'
  | 'trigger_disabled'
  | 'trigger_filtered'

/**
 * Decides what a GitHub delivery asks for. An issue is taken when it gets the `factory` label, or
 * when it is opened already carrying it. A comment, a review, a finished check, and an issue that
 * is closed, reopened or loses the label start nothing: they are routed, which is an intent for a
 * later step to act on. Everything else is recorded and ignored, with a code and the reason, so a
 * refusal can be explained later.
 */
export function decideIngress(event: string, payload: unknown, rules: Rules = {}): IngressDecision {
  const decision = parseDelivery(event, payload, rules.issue_labeled?.label)
  if (!decision.accept && !('intent' in decision)) return decision
  const rule = rules[decision.code]
  if (!rule) return decision
  const intent = 'intent' in decision ? decision.intent : undefined
  const association =
    intent && 'actorAssociation' in intent
      ? intent.actorAssociation
      : intent && 'authorAssociation' in intent
        ? intent.authorAssociation
        : event === 'issues'
          ? z.object({ issue: z.object({ author_association: z.string() }) }).safeParse(payload)
              .data?.issue.author_association
          : undefined
  if (matches(rule, association)) return decision
  return {
    accept: false,
    repository: decision.repository,
    code: rule.enabled ? 'trigger_filtered' : 'trigger_disabled',
    reason:
      decision.code +
      (rule.enabled ? ' rejected by author association filter' : ' disabled for this repository'),
  }
}

function parseDelivery(event: string, payload: unknown, extra?: string): IngressDecision {
  if (event === 'issues') return decideIssues(payload, extra)

  const route = ROUTES.get(event)
  if (!route || !route.actions.includes(actionOf(payload) ?? '')) {
    return {
      accept: false,
      code: 'event_not_issues',
      reason: `event "${event}" is not "issues"`,
      repository: repositoryOf(payload),
    }
  }
  const parsed = route.payload.safeParse(payload)
  return parsed.success ? routed(parsed.data) : invalid(payload, parsed.error)
}

function decideIssues(payload: unknown, extra?: string): IngressDecision {
  const parsed = issuesPayload.safeParse(payload)
  if (!parsed.success) return invalid(payload, parsed.error)

  const { action, label, issue, repository } = parsed.data
  const taken = {
    accept: true,
    code: 'issue_labeled',
    repository: repository.full_name,
    issueNumber: issue.number,
    issueTitle: issue.title,
    issueTextHash: issueTextHash(issue.title, issue.body),
    actorLogin: senderPayload.safeParse(payload).data?.sender.login ?? null,
  } as const

  const wanted =
    extra &&
    (action === 'opened' ? issue.labels.some((l) => l.name === extra) : label?.name === extra)
      ? extra
      : FACTORY_LABEL
  if (action === 'labeled') {
    if (label?.name === wanted) {
      return { ...taken, reason: `issue #${issue.number} received the "${wanted}" label` }
    }
    return {
      accept: false,
      code: 'label_not_factory',
      reason: `label "${label?.name ?? ''}" is not "${wanted}"`,
      repository: repository.full_name,
    }
  }

  if (action === 'opened' && issue.labels.some((l) => l.name === wanted)) {
    return {
      ...taken,
      reason: `issue #${issue.number} was opened with the "${wanted}" label`,
    }
  }

  const change = ISSUE_CHANGES.get(action)
  // Removing an unrelated label never withdraws work.
  if (change && (action !== 'unlabeled' || label?.name === wanted)) {
    const by = senderPayload.safeParse(payload)
    if (!by.success) return invalid(payload, by.error)
    return routed({
      intent: {
        kind: change.kind,
        repository: repository.full_name,
        issueNumber: issue.number,
        actorLogin: by.data.sender.login,
        ...(action === 'unlabeled' && wanted !== FACTORY_LABEL ? { removedLabel: wanted } : {}),
      },
      reason: `issue #${issue.number} ${action === 'unlabeled' ? `lost the "${wanted}" label` : change.what}`,
    })
  }

  return {
    accept: false,
    code: 'action_not_relevant',
    reason: `action "${action}" does not hand an issue to the factory`,
    repository: repository.full_name,
  }
}

const routed = ({ intent, reason }: Routed): IngressDecision => ({
  accept: false,
  code: intent.kind,
  reason,
  repository: intent.repository,
  intent,
})

const invalid = (payload: unknown, error: z.ZodError): IngressDecision => ({
  accept: false,
  code: 'payload_invalid',
  reason: z.prettifyError(error),
  repository: repositoryOf(payload),
})

function actionOf(payload: unknown): string | undefined {
  const parsed = z.object({ action: z.string() }).safeParse(payload)
  return parsed.success ? parsed.data.action : undefined
}

export function repositoryOf(payload: unknown): string | null {
  const parsed = z.object({ repository: repositoryPayload }).safeParse(payload)
  return parsed.success ? parsed.data.repository.full_name : null
}
