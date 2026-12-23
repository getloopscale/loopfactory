// Which repositories have queued runs that nobody starts, and why when it is known. Pure: `supervise.ts`
// reads the facts and records the findings.
import { issueRef } from './item-ref'
import { admit, type ProviderPause } from './provider-pause'

/** The runs of one repository waiting to start: due, or held with no end ('infinity'). */
export type QueueFacts = {
  repository: string
  /** Queued runs that are due or held. A run queued for later (a retry, a pause) waits on purpose. */
  waiting: number
  /** Of them, the ones held with no end, by the coordinator or a stopped line. */
  held: number
  /**
   * Runs queued again for after a pause of the sandbox provider (`deferWhilePaused`), not due yet. They are not in
   * `waiting`, but a pause that never ends holds them for ever (#1356). Absent counts as none.
   */
  deferred?: number
  /** The task of the run that waited longest, for the panel to link. */
  oldestTaskId: number
  /** Since when the run that waited longest has been waiting. */
  waitingSince: Date
  /** When a run of the repository last started (entered `sandbox`), or null when none ever did. */
  lastStartedAt: Date | null
}

/** What else the cause can be told from. */
export type QueueSurroundings = {
  /** When a run of any repository last started. */
  lastStartedAnywhere: Date | null
  /** The open line incidents, by repository. */
  stoppedLines: Map<string, { surface: string; issueNumber: number }>
  providerPause: ProviderPause | null
}

export type StalledQueue = {
  key: string
  kind: 'stalled'
  subject: 'queue'
  taskId: number
  ref: string
  detail: string
}

const minutes = (ms: number) => Math.round(ms / 60_000)

/**
 * Whether the pause of the sandbox provider still holds runs back. The stored pause outlives its end until a sandbox
 * starts, so an ended one holds nothing.
 */
const paused = (around: QueueSurroundings, now: Date) =>
  admit(around.providerPause, now).kind === 'wait'

/**
 * Whether the pause holds this repository's runs: it is in force, or it is still stored and runs wait for it. Each
 * run is queued again for just after the pause's end, and the one that probes then moves the end further, so between
 * an end and its probe the stored pause still holds the runs queued for it (#1356).
 */
const pauseHolds = (q: QueueFacts, around: QueueSurroundings, now: Date) =>
  around.providerPause !== null && (paused(around, now) || (q.deferred ?? 0) > 0)

/**
 * The start of the cause when the sandbox provider holds the runs: with `CHECK_WORKERS`, what tells the inbox that
 * the owner has to act (`inboxQueueAlerts`), here on the provider's account.
 */
export const PROVIDER_REFUSED = 'the sandbox provider refused for credit or spending'

/**
 * The end of a finding's detail when no run started in any repository: what tells the inbox that the owner should
 * look at the workers (`inboxQueueAlerts`).
 */
export const CHECK_WORKERS = 'check that the workers are running'

/** Why the runs wait, as far as the facts say. */
function causeOf(q: QueueFacts, around: QueueSurroundings, now: Date, quietMs: number): string {
  const line = around.stoppedLines.get(q.repository)
  if (q.held > 0 && line) {
    return `the line is stopped (${line.surface}, fix ${issueRef(line.issueNumber)}); its runs wait for the fix`
  }
  if (q.held > 0) {
    return 'the coordinator holds them until the fix of a failing test integrates, fails or goes to a person (prioritise)'
  }
  if (around.providerPause && pauseHolds(q, around, now)) {
    return `${PROVIDER_REFUSED} (${around.providerPause.reason}); runs start again once it accepts`
  }
  const anywhere = around.lastStartedAnywhere
  if (!anywhere || now.getTime() - anywhere.getTime() >= quietMs) {
    const since = anywhere ? ` for ${minutes(now.getTime() - anywhere.getTime())} minutes` : ''
    return `no run started in any repository${since}: ${CHECK_WORKERS}`
  }
  return 'the runners are busy with the runs of other repositories'
}

/** Whether due runs, held by nothing the factory knows of, have waited `idleMs` with no run started anywhere. */
function idleWorkers(q: QueueFacts, around: QueueSurroundings, now: Date, idleMs: number) {
  const since = now.getTime() - idleMs
  return (
    q.waiting > 0 &&
    q.held === 0 &&
    !paused(around, now) &&
    q.waitingSince.getTime() <= since &&
    (!around.lastStartedAnywhere || around.lastStartedAnywhere.getTime() <= since)
  )
}

/**
 * Whether the sandbox provider has refused for `idleMs` while runs of the repository wait for it, due or queued again
 * for after the pause, held by nothing else. Each probe enters `sandbox` for a moment, so no other check sees it.
 */
function providerHeld(q: QueueFacts, around: QueueSurroundings, now: Date, idleMs: number) {
  const since = around.providerPause ? Date.parse(around.providerPause.since) : Number.NaN
  return (
    q.waiting + (q.deferred ?? 0) > 0 &&
    q.held === 0 &&
    pauseHolds(q, around, now) &&
    !Number.isNaN(since) &&
    since <= now.getTime() - idleMs
  )
}

/**
 * A finding for each repository whose queued runs have waited longer than `stallMs` while none of its runs started
 * in that time. A queue of runs that start as others end is not stalled, however long it is. Sooner, once due runs
 * held by nothing known have waited `idleMs` while no run started in any repository: no worker seems to take them
 * (#1253), and the owner should not learn it an hour late. As soon, once the sandbox provider has refused for `idleMs`
 * while runs wait for it: nothing starts until the owner settles the provider's account (#1356).
 */
export function stalledQueues(
  queues: QueueFacts[],
  around: QueueSurroundings,
  now: Date,
  stallMs: number,
  idleMs: number = stallMs,
): StalledQueue[] {
  const before = now.getTime() - stallMs
  const quietMs = Math.min(idleMs, stallMs)
  return queues
    .filter(
      (q) =>
        idleWorkers(q, around, now, quietMs) ||
        providerHeld(q, around, now, quietMs) ||
        (q.waiting > 0 &&
          q.waitingSince.getTime() < before &&
          (!q.lastStartedAt || q.lastStartedAt.getTime() < before)),
    )
    .map((q) => ({
      key: `stalled:queue:${q.repository}`,
      kind: 'stalled',
      subject: 'queue',
      taskId: q.oldestTaskId,
      ref: q.repository,
      detail: `${stallOf(q, around, now)}: ${causeOf(q, around, now, quietMs)}`,
    }))
}

/** How many runs wait and for how long: since the provider first refused, when it holds them. */
function stallOf(q: QueueFacts, around: QueueSurroundings, now: Date): string {
  const since = around.providerPause ? Date.parse(around.providerPause.since) : Number.NaN
  if (!Number.isNaN(since) && q.held === 0 && pauseHolds(q, around, now)) {
    const total = q.waiting + (q.deferred ?? 0)
    const refused = now.getTime() - since
    const runs = total === 1 ? 'run' : 'runs'
    const verb = total === 1 ? 'waits' : 'wait'
    return `${total} queued ${runs} of ${q.repository} ${verb} for the sandbox provider, refused for ${minutes(refused)} minutes`
  }
  const runs = q.waiting === 1 ? 'run' : 'runs'
  const idle = now.getTime() - Math.max(q.waitingSince.getTime(), q.lastStartedAt?.getTime() ?? 0)
  return `${q.waiting} queued ${runs} of ${q.repository}, none started for ${minutes(idle)} minutes`
}
