/**
 * What the factory refuses or rewrites on its own, reported to the trust layer as enforcement events (#1960), so its
 * audit log holds every block and rewrite in the tenant, not only the guard's. An event names its kind, the policy it
 * stands for and the task or session, and never any part of the text that was refused or rewritten.
 *
 * Events leave through the `report-enforcement` job, one per event under its key, so a refusal seen twice is queued
 * once. The job posts the document's `EnforcementEventRequest` (`enforcementRequest`, #2039), whose only identity is
 * the masked marker: the service ignores any other field, so a job delivered again after a post that did arrive is a
 * second event in its log.
 */

import { z } from 'zod'

import { jobBackend } from '../factory/job-backend'

import {
  postEnforcementEvent,
  TrustOff,
  type EnforcementRequest,
  type TrustCallOptions,
  type TrustDirection,
} from './client'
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

/**
 * The leg of the agent loop each policy's content belongs to, from where the factory met it, never from what a user
 * typed: a refused tool call is a tool's input; public text and a stored transcript step are the factory's output; an
 * overlay adjustment is an input the factory was asked to apply.
 */
export const ENFORCEMENT_DIRECTIONS: Record<EnforcementPolicy, TrustDirection> = {
  only_tools: 'tool_input',
  public_text: 'output',
  redact_secrets: 'output',
  overlay_gate: 'input',
}

const POLICIES = Object.keys(ENFORCEMENT_POLICIES) as [EnforcementPolicy, ...EnforcementPolicy[]]

/**
 * The event as the factory builds it and the `report-enforcement` job receives it. Jobs already queued keep this
 * shape; `enforcementRequest` turns it into the body the service takes.
 */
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

/** How the event's kind is a decision of the service: a rewrite is a `modify`. */
const DECISIONS = { block: 'block', rewrite: 'modify' } as const

/**
 * The body of `POST enforcement-events` (#2039): `kind` as `decision`, `policy` as `validatorName`, `source` as
 * `category`, the policy's leg as `direction`, and a masked marker built from the decision and the event's key (ids
 * only, never the text) as `redacted`. The key, the task or session and the time are not sent apart: the document
 * takes no such fields, and the key, which names the task or session, is in the marker.
 */
export function enforcementRequest(event: EnforcementEvent): EnforcementRequest {
  const decision = DECISIONS[event.kind]
  return {
    decision,
    direction: ENFORCEMENT_DIRECTIONS[event.policy],
    redacted: `[${decision}] ${event.idempotencyKey}`,
    validatorName: event.policy,
    category: event.source,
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
 * Posts one event as `enforcementRequest` makes it, the body of the `report-enforcement` job. Answers false when the trust layer was turned off since
 * the event was queued: nothing to send. A rate limit or an unreachable service throws, for the queue to retry.
 */
export async function sendEnforcement(
  event: EnforcementEvent,
  options: TrustCallOptions = {},
): Promise<boolean> {
  try {
    await postEnforcementEvent(enforcementRequest(enforcementEventSchema.parse(event)), options)
    return true
  } catch (error) {
    if (error instanceof TrustOff) return false
    throw error
  }
}
