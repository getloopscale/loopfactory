/**
 * What the factory refuses or rewrites on its own, reported to the trust layer as enforcement events (#1960), so its
 * audit log holds every block and rewrite in the tenant, not only the guard's. An event names its kind, the policy it
 * stands for and the task or session, and never any part of the text that was refused or rewritten.
 *
 * Events leave through the `report-enforcement` job, one per event under its key, so a refusal seen twice is queued
 * once; the key also goes in the body, so a retry after a post that did arrive is one event for the service.
 */

import { z } from 'zod'

import { jobBackend } from '../factory/job-backend'

import { postEnforcementEvent, TrustOff, type TrustCallOptions } from './client'
import { trustBase, type TrustEnv } from './contract'

/** Each policy the factory enforces on its own, and whether it blocks or rewrites. */
export const ENFORCEMENT_POLICIES = {
  /** A tool an assistant did not declare is refused (`onlyTools`). */
  only_tools: 'block',
  /** Links, mentions and HTML in public text are broken (`plain()` in `factory/public-text.ts`). */
  public_text: 'rewrite',
  /** Secrets are removed from what is stored (`redactSecrets`). */
  redact_secrets: 'rewrite',
  /** An overlay adjustment that would loosen a gate is refused (`refusalOf`). */
  overlay_gate: 'block',
} as const

export type EnforcementPolicy = keyof typeof ENFORCEMENT_POLICIES

const POLICIES = Object.keys(ENFORCEMENT_POLICIES) as [EnforcementPolicy, ...EnforcementPolicy[]]

/** The event as the trust layer reads it from `POST enforcement-events`, and as the job receives it. */
export const enforcementEventSchema = z.object({
  idempotencyKey: z.string().min(1).max(300),
  kind: z.enum(['block', 'rewrite']),
  policy: z.enum(POLICIES),
  source: z.literal('loopfactory'),
  taskId: z.number().int().positive().optional(),
  sessionId: z.string().min(1).max(200).optional(),
  occurredAt: z.iso.datetime(),
})

export type EnforcementEvent = z.infer<typeof enforcementEventSchema>

/** Who the refusal happened to: a task, or a session (an assistant's run, an overlay adjustment). */
export type EnforcementSubject = { taskId: number } | { sessionId: string }

/** The one job that posts an event. */
export const ENFORCEMENT_JOB = 'report-enforcement'

/**
 * One event of `policy`. `key` tells this refusal apart from every other of the same policy and is built from ids,
 * never from the text.
 */
export function enforcementEvent(
  policy: EnforcementPolicy,
  subject: EnforcementSubject,
  key: string,
  at: Date = new Date(),
): EnforcementEvent {
  return {
    idempotencyKey: `${policy}/${key}`,
    kind: ENFORCEMENT_POLICIES[policy],
    policy,
    source: 'loopfactory',
    ...subject,
    occurredAt: at.toISOString(),
  }
}

/** Hands one event over to be reported. Never throws: a report that fails never undoes the refusal. */
export type ReportEnforcement = (event: EnforcementEvent) => void

/** Where a builder of public text reports that it rewrote what it was given, and under which key. */
export type RewriteReport = { key: string; to: ReportEnforcement }

export type EnqueueEnforcement = (job: {
  name: string
  input: EnforcementEvent
  idempotencyKey: string
}) => Promise<unknown>

const enqueueWithBackend: EnqueueEnforcement = (job) => jobBackend().enqueue(job)

function trustOn(env: TrustEnv): boolean {
  try {
    return trustBase(env) !== undefined
  } catch {
    // A configuration outside the contract stops the factory at startup; here it only means nothing is sent.
    return false
  }
}

/** Queues the event's job under its key, only when the trust layer is configured. Never throws. */
export async function queueEnforcement(
  event: EnforcementEvent,
  env: TrustEnv = process.env,
  enqueue: EnqueueEnforcement = enqueueWithBackend,
): Promise<boolean> {
  if (!trustOn(env)) return false
  try {
    await enqueue({ name: ENFORCEMENT_JOB, input: event, idempotencyKey: event.idempotencyKey })
    return true
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'enforcement_not_queued',
        policy: event.policy,
        key: event.idempotencyKey,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    return false
  }
}

/** `queueEnforcement` as a `ReportEnforcement`: the caller does not wait for it. */
export const reportEnforcement: ReportEnforcement = (event) => {
  void queueEnforcement(event)
}

/**
 * Posts one event, the body of the `report-enforcement` job. Answers false when the trust layer was turned off since
 * the event was queued: nothing to send. A rate limit or an unreachable service throws, for the queue to retry.
 */
export async function sendEnforcement(
  event: EnforcementEvent,
  options: TrustCallOptions = {},
): Promise<boolean> {
  try {
    await postEnforcementEvent(enforcementEventSchema.parse(event), options)
    return true
  } catch (error) {
    if (error instanceof TrustOff) return false
    throw error
  }
}
