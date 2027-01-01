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
  if (around.providerPause && paused(around, now)) {
    return `the sandbox provider refused for credit or spending (${around.providerPause.reason}); runs start again once it accepts`
  }
  const anywhere = around.lastStartedAnywhere
  if (!anywhere || now.getTime() - anywhere.getTime() >= quietMs) {
    const since = anywhere ? ` for ${minutes(now.getTime() - anywhere.getTime())} minutes` : ''
    return `no run started in any repository${since}: ${CHECK_WORKERS}`
  }
  return 'the runners are busy with the runs of other repositories'
}

/**
 * Whether due runs, not held by the coordinator or a stopped line, have waited `idleMs` with no run started
 * anywhere. A paused sandbox provider counts too: the runs wait all the same, and the panel should say why well
 * before `stallMs` instead of reading as healthy (#2026). `causeOf` names the pause.
 */
function idleWorkers(q: QueueFacts, around: QueueSurroundings, now: Date, idleMs: number) {
  const since = now.getTime() - idleMs
  return (
    q.waiting > 0 &&
    q.held === 0 &&
    q.waitingSince.getTime() <= since &&
    (!around.lastStartedAnywhere || around.lastStartedAnywhere.getTime() <= since)
  )
}

/**
 * A finding for each repository whose queued runs have waited longer than `stallMs` while none of its runs started
 * in that time. A queue of runs that start as others end is not stalled, however long it is. Sooner, once due runs
 * held by nothing known have waited `idleMs` while no run started in any repository: no worker seems to take them
 * (#1253), and the owner should not learn it an hour late.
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
        (q.waiting > 0 &&
          q.waitingSince.getTime() < before &&
          (!q.lastStartedAt || q.lastStartedAt.getTime() < before)),
    )
    .map((q) => {
      const runs = q.waiting === 1 ? 'run' : 'runs'
      const idle =
        now.getTime() - Math.max(q.waitingSince.getTime(), q.lastStartedAt?.getTime() ?? 0)
      return {
        key: `stalled:queue:${q.repository}`,
        kind: 'stalled',
        subject: 'queue',
        taskId: q.oldestTaskId,
        ref: q.repository,
        detail: `${q.waiting} queued ${runs} of ${q.repository}, none started for ${minutes(idle)} minutes: ${causeOf(q, around, now, quietMs)}`,
      }
    })
}
