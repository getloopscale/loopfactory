import type { Column, Stage, TaskCard } from './panel'

/**
 * The business board (#1193): the requests of product managers and stakeholders, in columns a person who never reads
 * a pull request understands. A column is derived from the task's technical stage and never mirrors it: several
 * stages land in one column, and the card never names the stage.
 */
export const BUSINESS_COLUMNS = [
  'needs_answer',
  'queued',
  'being_built',
  'with_engineering',
  'ready',
  'to_accept',
  'accepted',
  'cancelled',
] as const
export type BusinessColumn = (typeof BUSINESS_COLUMNS)[number]

/**
 * The column of each stage taken alone. A `Record` over `Stage`, so a new stage without a column does not compile,
 * and `business-board.test.ts` fails on a stage of `TASK_STAGES` missing here. The card's own column refines it
 * (`businessColumn`): a failed task that runs again by itself is queued, approved work not yet integrated is still
 * being built, a resolved task waits for the release that carries its commit.
 */
export const STAGE_COLUMN: Record<Stage, BusinessColumn> = {
  intake: 'queued',
  sandbox: 'being_built',
  plan: 'being_built',
  build: 'being_built',
  push: 'being_built',
  verify: 'being_built',
  review: 'being_built',
  waiting: 'needs_answer',
  merge: 'being_built',
  pr: 'being_built',
  done: 'ready',
  released: 'to_accept',
  handoff: 'with_engineering',
  failed: 'with_engineering',
  cancelled: 'cancelled',
}

/** The column of each column of the Engineering board, which is the stage with what the task's record adds. */
const BY_COLUMN: Record<Column, BusinessColumn> = {
  queued: 'queued',
  retrying: 'queued',
  working: 'being_built',
  merge: 'being_built',
  waiting: 'needs_answer',
  attention: 'with_engineering',
  review: 'ready',
  resolved: 'ready',
  released: 'to_accept',
}

/** A changesets tag, `name@version`: one package's release. */
const PACKAGE_TAG = /.@\d/

/**
 * What a `released` stage event says was shipped, and in which versions. The stage is entered for a release that
 * shipped, and also for a publication that failed (`releaseError`, `published: false`), one still on its way
 * (`publishing`), and a catch-up that found the commit of resolved work on the release branch without a release of
 * its own. Only a version that holds the task's change is evidence that it shipped: one the release recorded for the
 * task (`versions`), or a tag of the repository's own release. Everything else, a package the task's change is not
 * known to be in included, waits in Ready for a release that does.
 */
export function shipmentOf(detail: Record<string, unknown> | null | undefined): {
  shipped: boolean
  versions: string[]
} {
  const failed =
    !detail || !!detail.releaseError || detail.published === false || !!detail.publishing
  if (failed || typeof detail.tag !== 'string') return { shipped: false, versions: [] }
  const all = detail.tag
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '')
  // The versions that hold this task's change, as the release recorded them for it (`versionsFor` in `ship.ts`). A
  // record without them names only what the whole release published: a tag of the repository's own release holds
  // everything in it, a package's tag only that package, so none of those is the task's unless recorded so.
  const versions = Array.isArray(detail.versions)
    ? detail.versions.filter((v): v is string => typeof v === 'string' && all.includes(v))
    : all.every((tag) => !PACKAGE_TAG.test(tag))
      ? all
      : []
  return { shipped: versions.length > 0, versions }
}

/**
 * What the Engineering card does not say and the business column needs: whether the last `released` event shipped
 * in a named version (`shipmentOf`), whether the question a waiting task stopped on has its answer stored, so it
 * only waits for a worker to resume it, whether a request made on the board (a `business_request` for its issue) is
 * behind it (#1980), and the decision a person took on what shipped (#1858).
 */
export type ColumnFacts = {
  shipped: boolean
  answered: boolean
  requested: boolean
  review?: LiveReview['kind']
}

/**
 * The one place a task's business column is decided, from what the Engineering board knows of it and `facts`. A
 * request that shipped waits in `to_accept` for its requester however long it takes: accepted, it is `accepted`; sent
 * back for changes, it is still `to_accept` here and `nestFollowUps` shows it inside its follow-up instead of on its
 * own. What shipped with no request behind it has nobody to accept it, so it is `accepted` when it ships (#1980).
 */
export function businessColumn(
  card: Pick<TaskCard, 'stage' | 'column'>,
  facts: ColumnFacts,
): BusinessColumn {
  if (card.stage === 'cancelled') return STAGE_COLUMN.cancelled
  if (card.stage === 'released' && !facts.shipped) return 'ready'
  if (card.stage === 'waiting' && facts.answered) return 'queued'
  const column = BY_COLUMN[card.column]
  if (column !== 'to_accept') return column
  return !facts.requested || facts.review === 'accepted' ? 'accepted' : column
}

/**
 * The board's cards with every request sent back for changes taken out and shown inside the card of its follow-up
 * (#1858): it no longer waits for a decision, its follow-up does. A request whose follow-up is not on the board stays
 * where it is, with its link to the follow-up.
 */
export function nestFollowUps(cards: readonly BusinessCard[]): BusinessCard[] {
  const key = (repository: string, issueNumber: number) =>
    `${repository.toLowerCase()}#${issueNumber}`
  const byIssue = new Map(
    cards.flatMap((c) =>
      c.issueNumber === null ? [] : [[key(c.repository, c.issueNumber), c] as const],
    ),
  )
  const nested = new Map<BusinessCard, NonNullable<BusinessCard['followUpOf']>>()
  const hidden = new Set<BusinessCard>()
  for (const c of cards) {
    if (c.review?.kind !== 'changes') continue
    const followUp = byIssue.get(key(c.repository, c.review.number))
    if (!followUp || followUp === c) continue
    hidden.add(c)
    nested.set(followUp, {
      issueNumber: c.issueNumber,
      title: c.title,
      url: c.url,
      versions: c.versions,
      inProduction: c.inProduction ?? false,
    })
  }
  return cards
    .filter((c) => !hidden.has(c))
    .map((c) => (nested.has(c) ? { ...c, followUpOf: nested.get(c) } : c))
}

export type ColumnEvent = { stage: Stage; at: string; detail: Record<string, unknown> | null }

/**
 * The column a past stage event put the task in, from its stage, what it recorded and the event that followed it,
 * the same facts `businessColumn` reads for the card: a `done` that integrated (`mergedSha`) or found the work already
 * done (`unchanged`), or a person resolved (`decision: 'resolve'`), is ready, one waiting for its merge is still being built; a failure the factory did run again by
 * itself (the next event is an automatic intake) was queued, any other waited for a person; a `released` that did not
 * ship in a named version waits for a release. The last event, whose next is not known yet, is the card's to decide.
 */
export function eventColumn(event: ColumnEvent, next?: ColumnEvent): BusinessColumn {
  switch (event.stage) {
    case 'done':
      return typeof event.detail?.mergedSha === 'string' ||
        event.detail?.unchanged === true ||
        event.detail?.decision === 'resolve'
        ? 'ready'
        : 'being_built'
    case 'failed':
      return next?.stage === 'intake' && next.detail?.automatic === true
        ? 'queued'
        : 'with_engineering'
    case 'released':
      return shipmentOf(event.detail).shipped ? 'to_accept' : 'ready'
    default:
      return STAGE_COLUMN[event.stage]
  }
}

/** The columns a card waits on a person in: there it is marked stalled after `STALLED_MS`. */
export const WAITING_ON_A_PERSON: readonly BusinessColumn[] = ['needs_answer', 'with_engineering']
export const STALLED_MS = 2 * 24 * 60 * 60 * 1000

/**
 * Since when a task is in `column`, from its stage events in order: the first of the trailing events that all put it
 * in that column (`eventColumn`), so a move from build to review keeps the time and a return to the column starts it
 * again. A last failure is in the card's column, which knows whether it runs again by itself. A column no event gives
 * (a waiting task whose answer is stored is queued) counts from `latest` when given (the answer's time), else from the
 * last event. With no event, `fallback` (when the task was created). `opened`, when the request was made on the board
 * before its issue reached the factory, is where a column the task has been in since its first event starts: a
 * delivery that came late does not make the request younger.
 */
export function columnSince(
  events: readonly ColumnEvent[],
  column: BusinessColumn,
  fallback: string,
  latest?: string,
  opened?: string,
): string {
  const earliest = (a: string, b?: string) =>
    b !== undefined && Date.parse(b) < Date.parse(a) ? b : a
  const last = events.at(-1)
  if (!last) return latest ?? earliest(fallback, opened)
  const columnAt = (i: number) =>
    i === events.length - 1 && events[i].stage === 'failed'
      ? column
      : eventColumn(events[i], events[i + 1])
  if (columnAt(events.length - 1) !== column) return latest ?? last.at
  let i = events.length - 1
  while (i > 0 && columnAt(i - 1) === column) i--
  return i === 0 ? earliest(events[0].at, opened) : events[i].at
}

/** Whether a card has waited on a person for two days or more. */
export function stalled(column: BusinessColumn, since: string, now: number): boolean {
  return WAITING_ON_A_PERSON.includes(column) && now - Date.parse(since) >= STALLED_MS
}

/** How long a delivered request may wait for its acceptance before the board marks it as not reviewed (#1858). */
export const UNREVIEWED_MS = 7 * 24 * 60 * 60 * 1000

/** For how many whole days a card in `to_accept` has not been reviewed, once it is there for more than seven; else null. */
export function notReviewedDays(column: BusinessColumn, since: string, now: number): number | null {
  const waited = now - Date.parse(since)
  return column === 'to_accept' && waited > UNREVIEWED_MS ? Math.floor(waited / 86_400_000) : null
}

/** The kinds of request the board offers, each the label its issue gets. */
export const REQUEST_KINDS = [
  'bug',
  'feature',
  'performance',
  'documentation',
  'configuration',
] as const
export type RequestKind = (typeof REQUEST_KINDS)[number]

/**
 * Whether a request is of a kind that comes back more often: studies of agent pull requests find bug fixes and
 * performance work returned for another round more often than documentation or configuration.
 */
export function mayTakeMoreRounds(labels: readonly string[]): boolean {
  return labels.some((label) => /^(bug|performance|perf)$/i.test(label.trim()))
}

/** The priorities a PM may give a request: `priority:1` goes first. */
export const PRIORITIES = [1, 2, 3, 4, 5] as const

/* Limit the input before plain() expands it for GitHub. */
export const REVIEW_NOTE_LIMIT = 2_000

/** A confirmed decision on a shipped request. */
export type LiveReview =
  { kind: 'accepted'; actor: string; at: string } | { kind: 'changes'; number: number; url: string }

/* Reuse describes this submission only. It is not a property of the card. */
export type LiveReviewResult = LiveReview &
  ({ kind: 'accepted' } | { kind: 'changes'; reused: boolean })

/** One request on the business board. */
export type BusinessCard = {
  plan?: {
    id: number
    status: 'planning' | 'ready' | 'failed' | 'created'
    confirmed: boolean
    total: number
    filed: number
    live: number
    canOpen: boolean
    steps: { title: string; column: BusinessColumn; issueNumber: number | null }[]
  }
  review?: LiveReview
  canAskForChanges?: boolean
  /** The task, or null for a request whose issue the factory has not taken yet. */
  taskId: number | null
  repository: string
  /** Null while its issue is being opened. */
  issueNumber: number | null
  /**
   * For a request whose issue is not known yet: `opening` while GitHub may still answer, `unconfirmed` once the
   * factory could not tell whether GitHub opened it (sending the same form again settles it). Null otherwise.
   */
  opening: 'opening' | 'unconfirmed' | null
  /** The submission of such a request, for its creator to check again; null otherwise. */
  claim: string | null
  url: string
  title: string
  column: BusinessColumn
  /** Since when it is in its column. */
  since: string
  stalled: boolean
  /** Its place in the line of runs and resumes the worker serves, from 1; null when it is not queued or has no place yet. */
  queuePosition: number | null
  /** The question it waits on, in "Needs your answer". */
  question: {
    id: number
    text: string
    automaticAnswerAt?: string
    /** The deleted test files the newest review holds as major, which the owner may waive in the answer (#1642). */
    waivable?: string[]
  } | null
  /**
   * The question answered from the board whose comment on the issue is not confirmed: the answer counts already, and
   * sending it again posts the comment unless GitHub has it. Its step may differ from the active question or review.
   */
  unpostedAnswer: { taskId: number; questionId: number } | null
  /** The versions it shipped in, in `to_accept` and `accepted`, from the release that shipped it. */
  versions: string[]
  /** Whether those versions run in production: only for the factory's own repository, which deploys every release. */
  inProduction?: boolean
  /** In `to_accept`, for how many days it waits for a decision once that is more than seven; null otherwise. */
  notReviewedDays?: number | null
  /** In `accepted`, set when it shipped with no request made on the board behind it, so nobody accepted it (#1980). */
  unrequested?: true
  /** The request this one follows up, sent back for changes, shown inside this card instead of on its own. */
  followUpOf?: {
    issueNumber: number | null
    title: string
    url: string
    versions: string[]
    inProduction: boolean
  }
  /** A passed Release check round of the same repository and one of those versions, if one passed. */
  releaseCheck: { roundId: number; tag: string; passedAt: string } | null
  mayTakeMoreRounds: boolean
  priority: number | null
  /** Whether the person asking created it. */
  mine: boolean
}

export type BusinessBoardView = {
  role: 'owner' | 'requester' | 'pm' | 'viewer'
  cards: BusinessCard[]
  /** The repositories a request may go to: the enabled ones. */
  repositories: string[]
  /** How many accepted requests shipped before the recent window (#1237, #1858); they are in `cards` only when asked for. */
  olderLive: number
  /** The measures of the requests this viewer sees, over the period they picked (#1195). */
  metrics: BusinessMetrics
}

/** The periods a viewer may pick for the measures, in days back from now. */
export const METRIC_PERIODS = [30, 90, 365] as const
export type MetricPeriod = (typeof METRIC_PERIODS)[number]
export const DEFAULT_METRIC_PERIOD: MetricPeriod = 30

/**
 * The measures of the business board over a period: the requests that went live in it (their release shipped in the
 * period), and those labelled in it that are not live yet (open). A measure is null when no request of the period
 * gives it a value, so the board says there is no data instead of showing zero.
 */
export type BusinessMetrics = {
  periodDays: MetricPeriod
  /** Requests that went live in the period. */
  live: number
  reviews: { accepted: number; changes: number; unreviewed: number }
  /** Requests labelled in the period that are not live. */
  open: number
  /** From the issue being labelled to the release that shipped it, in milliseconds. */
  requestToLive: { medianMs: number; p90Ms: number } | null
  /** The time each live request spent in "Needs your answer": its median, and the share of all the time to live. */
  waitingOnBusiness: { medianMs: number; share: number } | null
  /** The share of live requests with no handoff and no answer from a person after intake. */
  liveWithoutPerson: number | null
  /** The share of live requests a person sent back with "Ask for changes". */
  sentBack: number | null
  /**
   * The mean agent cost of a live request, in dollars; `incomplete` when a pass reported no cost. Absent for a
   * requester, who never sees cost.
   */
  costPerRequest?: { meanUsd: number; incomplete: boolean } | null
}

/** A round's journeys as a PM reads them: what was done and seen, never the screenshots. */
export type BusinessRoundView = {
  id: number
  tag: string
  repository: string
  passedAt: string | null
  journeys: {
    title: string
    state: string
    steps: string[]
    oracle: string
    observed: string | null
  }[]
}
