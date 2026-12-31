/**
 * The Console's rate limit on trace exports (#1906). A 429, or a 503 that says when to come back (`Retry-After`), is a
 * wait, not a failure: the export closes a gate for its destination until then, queues itself again for after it,
 * and spends no attempt. Every other export to that destination waits for the gate instead of finding the limit on
 * its own, and once the gate ends one export probes while the others wait `PROBE_GAP_MS` more, so at most one request
 * a second reaches a destination that is still limiting. Pure: `rate-limit-store.ts` keeps the gate in Postgres.
 */

import { DEFAULT_RETRY_AFTER_MS, LoopTraceRateLimited, retryAfterMs } from './evaluators'

/** The attempts of an `export-trace`, counted across its waits for the rate limit. */
export const EXPORT_MAX_ATTEMPTS = 5

/** The longest the factory waits on one `Retry-After`: a date far away, or a huge number, is read as this. */
export const MAX_WAIT_MS = 60 * 60_000

/** How long the other exports wait while one probes a destination whose gate ended. */
export const PROBE_GAP_MS = 1_000

/** Exports queued again for after a gate are spread over this, so they do not all come back at the same instant. */
export const WAIT_SPREAD_MS = 30_000

export { DEFAULT_RETRY_AFTER_MS }

/** The trace endpoint refused for its rate limit: send again once `retryAfterMs` has passed. */
export class TraceRateLimited extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number,
  ) {
    super(`the trace endpoint answered ${status}`)
    this.name = 'TraceRateLimited'
  }
}

/**
 * The wait an answer asks for, in milliseconds, or nothing when it is no rate limit: a 429 (with or without
 * `Retry-After`) or a 503 with `Retry-After`. Never more than `MAX_WAIT_MS`.
 */
export function limitOf(
  status: number,
  retryAfter: string | null,
  now: Date = new Date(),
): number | undefined {
  const said = retryAfter !== null && retryAfter.trim() !== ''
  if (status !== 429 && !(status === 503 && said)) return undefined
  return Math.min(MAX_WAIT_MS, retryAfterMs(retryAfter, now))
}

/** A destination's gate: its host (`traceDestination`), until when it holds, since when. ISO times. */
export type TraceGate = { destination: string; until: string; since: string }

/** The gate after a refusal: never shorter than the one in force for the same destination. */
export function gateAfter(
  previous: TraceGate | null,
  destination: string,
  waitMs: number,
  now: Date,
): TraceGate {
  const same = previous?.destination === destination ? previous : null
  const previousEnd = same ? Date.parse(same.until) : Number.NaN
  const end = Math.max(now.getTime() + waitMs, Number.isNaN(previousEnd) ? 0 : previousEnd)
  return {
    destination,
    until: new Date(end).toISOString(),
    since: same?.since ?? now.toISOString(),
  }
}

/** What an export does before it sends: `go`, `wait` for the gate, or `probe` as the one that may try. */
export type ExportAdmission =
  { kind: 'go' } | { kind: 'wait'; until: Date } | { kind: 'probe'; next: TraceGate }

/** Whether an export to `destination` may send now, under the gate stored. */
export function admitExport(
  gate: TraceGate | null,
  destination: string,
  now: Date,
): ExportAdmission {
  // A gate of another destination holds nothing: the factory moved to another LoopTrace.
  if (!gate || gate.destination !== destination) return { kind: 'go' }
  const until = Date.parse(gate.until)
  // A gate whose end cannot be read holds nothing: a stuck gate would stop every export.
  if (Number.isNaN(until)) return { kind: 'go' }
  if (now.getTime() < until) return { kind: 'wait', until: new Date(until) }
  return {
    kind: 'probe',
    next: { ...gate, until: new Date(now.getTime() + PROBE_GAP_MS).toISOString() },
  }
}

/** A stored gate, or nothing when none is stored or what is stored is not one. */
export function parseGate(value: string | undefined): TraceGate | null {
  if (value === undefined) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { destination, until, since } = parsed as Record<string, unknown>
  if (typeof destination !== 'string' || typeof until !== 'string' || typeof since !== 'string') {
    return null
  }
  return { destination, until, since }
}

/** The delay of an export queued again: to the gate's end plus `spreadMs`, in whole seconds, at least one. */
export function deferSeconds(until: Date, now: Date, spreadMs: number): number {
  return Math.max(1, Math.ceil((until.getTime() - now.getTime() + spreadMs) / 1000))
}

/**
 * The key of an export queued again, unique to the moment: a key the queue already holds (the export's own) would
 * answer with the delivery being acknowledged, and the export would be left with no job (#1356).
 */
export function waitKey(runId: number, now: Date, random: number = Math.random()): string {
  return `trace-wait-${runId}-${now.getTime()}-${Math.floor(random * 1e9)}`
}

/** Admission as the store answers it: `probe` is whether this export claimed the probe of an ended gate. */
export type Admitted = { kind: 'go'; probe: boolean } | { kind: 'wait'; until: Date }

/** The gate's reads and writes, and how an export queues itself again. */
export type LimitDeps = {
  now(): Date
  admit(destination: string, now: Date): Promise<Admitted>
  /** Closes the gate for `waitMs` from `now` (never shortening it) and returns its end. */
  close(destination: string, waitMs: number, now: Date): Promise<Date>
  /** Ends the gate: the destination accepted the probe. */
  open(destination: string): Promise<void>
  /** Queues the export again for after `until`; this delivery then ends without spending an attempt. */
  defer(until: Date, now: Date): Promise<void>
}

export type UnderLimit = { kind: 'done'; sent: boolean } | { kind: 'deferred'; until: Date }

/**
 * Runs one export under its destination's gate. `work` reads the payload and sends it, and says whether it sent; a
 * `TraceRateLimited` or `LoopTraceRateLimited` it throws closes the gate and defers the export. Any other error goes
 * to the caller.
 */
export async function sendUnderLimit(
  destination: string | undefined,
  work: () => Promise<boolean>,
  deps: LimitDeps,
): Promise<UnderLimit> {
  // With no base, nothing is sent and there is no limit to wait for.
  if (!destination) return { kind: 'done', sent: await work() }
  const now = deps.now()
  const admitted = await deps.admit(destination, now)
  if (admitted.kind === 'wait') {
    await deps.defer(admitted.until, now)
    return { kind: 'deferred', until: admitted.until }
  }
  let sent: boolean
  try {
    sent = await work()
  } catch (error) {
    // `LoopTraceRateLimited` is a 429 of another route the job calls, such as an annotation's (#1890).
    if (!(error instanceof TraceRateLimited || error instanceof LoopTraceRateLimited)) throw error
    const refusedAt = deps.now()
    const waitMs = Math.min(MAX_WAIT_MS, error.retryAfterMs)
    const until = await deps.close(destination, waitMs, refusedAt)
    await deps.defer(until, refusedAt)
    return { kind: 'deferred', until }
  }
  // Only a probe that was answered ends the gate; an export that sent nothing tells nothing of the limit.
  if (admitted.probe && sent) await deps.open(destination)
  return { kind: 'done', sent }
}
