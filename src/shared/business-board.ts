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

/** The one place a task's business column is decided, from what the Engineering board knows of it. */
export function businessColumn(card: Pick<TaskCard, 'stage' | 'column'>): BusinessColumn {
  if (card.stage === 'cancelled') return STAGE_COLUMN.cancelled
  return BY_COLUMN[card.column]
}

/** The columns a card waits on a person in: there it is marked stalled after `STALLED_MS`. */
export const WAITING_ON_A_PERSON: readonly BusinessColumn[] = ['needs_answer', 'with_engineering']
export const STALLED_MS = 2 * 24 * 60 * 60 * 1000

/**
 * Since when a task is in `column`, from its stage events in order: the first of the trailing events that all land
 * in that column, so a move from build to review keeps the time and a return to the column starts it again. A
 * column the last stage alone does not give (a failure that runs again, approved work waiting for its merge) counts
 * from the last event. With no event, `fallback` (when the task was created).
 */
export function columnSince(
  events: readonly { stage: Stage; at: string }[],
  column: BusinessColumn,
  fallback: string,
): string {
  const last = events.at(-1)
  if (!last) return fallback
  if (STAGE_COLUMN[last.stage] !== column) return last.at
  let since = last.at
  for (let i = events.length - 1; i >= 0 && STAGE_COLUMN[events[i].stage] === column; i--)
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
  issueNumber: number
  url: string
  title: string
  column: BusinessColumn
  /** Since when it is in its column. */
  since: string
  stalled: boolean
  /** Its place in the queue of runs, from 1; null when it is not queued or has no place yet. */
  queuePosition: number | null
  /** The question it waits on, in "Needs your answer". */
  question: { id: number; text: string; answered: boolean } | null
  /** The version it shipped in, in "Live"; null while none is known. */
  version: string | null
  /** The Release check round of that version that passed, if one did. */
  releaseCheck: { roundId: number; passedAt: string } | null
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
