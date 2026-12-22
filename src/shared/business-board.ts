import { retryableFailure, type Column, type Stage, type TaskCard } from './panel'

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
  'live',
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
  released: 'live',
  handoff: 'with_engineering',
  failed: 'with_engineering',
  // The issue was closed or lost its label: nothing more happens without a person.
  cancelled: 'with_engineering',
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
  released: 'live',
}

/**
 * What a `released` stage event says was shipped. The stage is entered for a release that shipped, and also for a
 * publication that failed (`releaseError`, `published: false`) or one still on its way (`publishing`): those did not
 * ship, and their tasks go out with the next release that holds their merge. A shipped one names its versions in
 * `tag`, several joined by commas when a changesets release published several packages. No detail is no evidence.
 */
export function shipmentOf(detail: Record<string, unknown> | null | undefined): {
  shipped: boolean
  versions: string[]
} {
  if (!detail) return { shipped: false, versions: [] }
  const shipped = !detail.releaseError && detail.published !== false && !detail.publishing
  const versions =
    shipped && typeof detail.tag === 'string'
      ? detail.tag
          .split(',')
          .map((tag) => tag.trim())
          .filter((tag) => tag !== '')
      : []
  return { shipped, versions }
}

/**
 * What the Engineering card does not say and the business column needs: whether the last `released` event shipped
 * (`shipmentOf`), and whether the question a waiting task stopped on has its answer stored, so it only waits for a
 * worker to resume it.
 */
export type ColumnFacts = { shipped: boolean; answered: boolean }

/** The one place a task's business column is decided, from what the Engineering board knows of it and `facts`. */
export function businessColumn(
  card: Pick<TaskCard, 'stage' | 'column'>,
  facts: ColumnFacts,
): BusinessColumn {
  if (card.stage === 'cancelled') return STAGE_COLUMN.cancelled
  if (card.stage === 'released' && !facts.shipped) return 'ready'
  if (card.stage === 'waiting' && facts.answered) return 'queued'
  return BY_COLUMN[card.column]
}

/**
 * The column a stage event put the task in, from its stage and what the event recorded, the same facts
 * `businessColumn` reads for the card: a `done` that integrated (`mergedSha`) or found the work already done
 * (`unchanged`) is ready, one waiting for its merge is still being built; a failure the factory runs again by itself
 * is queued; a `released` that did not ship waits for a release.
 */
export function eventColumn(stage: Stage, detail: Record<string, unknown> | null): BusinessColumn {
  switch (stage) {
    case 'done':
      return typeof detail?.mergedSha === 'string' || detail?.unchanged === true
        ? 'ready'
        : 'being_built'
    case 'failed':
      return retryableFailure(detail) ? 'queued' : 'with_engineering'
    case 'released':
      return shipmentOf(detail).shipped ? 'live' : 'ready'
    default:
      return STAGE_COLUMN[stage]
  }
}

/** The columns a card waits on a person in: there it is marked stalled after `STALLED_MS`. */
export const WAITING_ON_A_PERSON: readonly BusinessColumn[] = ['needs_answer', 'with_engineering']
export const STALLED_MS = 2 * 24 * 60 * 60 * 1000

export type ColumnEvent = { stage: Stage; at: string; detail: Record<string, unknown> | null }

/**
 * Since when a task is in `column`, from its stage events in order: the first of the trailing events that all put it
 * in that column (`eventColumn`), so a move from build to review keeps the time and a return to the column starts it
 * again. A column no event gives (a waiting task whose answer is stored is queued) counts from `latest` when given (the
 * answer's time), else from the last event. With no event, `fallback` (when the task was created).
 */
export function columnSince(
  events: readonly ColumnEvent[],
  column: BusinessColumn,
  fallback: string,
  latest?: string,
): string {
  const last = events.at(-1)
  if (!last) return latest ?? fallback
  if (eventColumn(last.stage, last.detail) !== column) return latest ?? last.at
  let since = last.at
  for (
    let i = events.length - 1;
    i >= 0 && eventColumn(events[i].stage, events[i].detail) === column;
    i--
  )
    since = events[i].at
  return since
}

/** Whether a card has waited on a person for two days or more. */
export function stalled(column: BusinessColumn, since: string, now: number): boolean {
  return WAITING_ON_A_PERSON.includes(column) && now - Date.parse(since) >= STALLED_MS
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

/** One request on the business board. */
export type BusinessCard = {
  /** The task, or null for a request whose issue the factory has not taken yet. */
  taskId: number | null
  repository: string
  /** Null while its issue is being opened. */
  issueNumber: number | null
  url: string
  title: string
  column: BusinessColumn
  /** Since when it is in its column. */
  since: string
  stalled: boolean
  /** Its place in the queue of runs, from 1; null when it is not queued or has no place yet. */
  queuePosition: number | null
  /** The question it waits on, in "Needs your answer". */
  question: { id: number; text: string; answerSent: boolean } | null
  /** The versions it shipped in, in "Live", from the release that shipped it; empty when that release named none. */
  versions: string[]
  /** A passed Release check round of the same repository and one of those versions, if one passed. */
  releaseCheck: { roundId: number; tag: string; passedAt: string } | null
  mayTakeMoreRounds: boolean
  priority: number | null
  /** Whether the person asking created it. */
  mine: boolean
}

export type BusinessBoardView = {
  role: 'owner' | 'requester' | 'pm'
  cards: BusinessCard[]
  /** The repositories a request may go to: the enabled ones. */
  repositories: string[]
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
