import type { RoutePolicyInput, RouteSubject } from 'loopzero/server/define'

import type { PanelRole } from '../../shared/panel'

/** Why a subject is refused: a machine key outside its scope names the scope it lacks (#1756). */
function refusalOf(subject: RouteSubject | null | undefined, otherwise: string): string {
  const refusal = (subject as { refusal?: unknown } | null | undefined)?.refusal
  return typeof refusal === 'string' && refusal !== '' ? refusal : otherwise
}

/**
 * Only the owner: signed in, or a machine key inside its scope for this request (`context.ts` decides). Everything
 * under /api/panel uses it except the login itself.
 */
export const ownerOnly = ({ subject }: RoutePolicyInput) =>
  subject?.id === 'owner'
    ? true
    : { allowed: false as const, reason: refusalOf(subject, 'sign in to the panel') }

/** Only the owner signed in with an account, never a machine key: what manages the keys themselves. */
export const ownerSession = ({ subject }: RoutePolicyInput) =>
  subject?.id === 'owner' && !('machine' in subject)
    ? true
    : {
        allowed: false as const,
        reason: refusalOf(subject, 'sign in to the panel with an account'),
      }

const PERSON_ROLES: readonly string[] = ['requester', 'pm', 'viewer']

/** The role of a subject `context.ts` built, or none for anyone else. */
export function roleOf(subject: RouteSubject | null | undefined): PanelRole | null {
  if (!subject) return null
  if (subject.id === 'owner') return 'owner'
  return /^person:\d+$/.test(subject.id) && PERSON_ROLES.includes(subject.role as string)
    ? (subject.role as PanelRole)
    : null
}

/**
 * A route that admits the roles it names (#1192). The owner is always admitted: it may do everything. A route that
 * admits `requester` must also narrow what it answers with `creatorScope`.
 */
export function roles(...admitted: readonly Exclude<PanelRole, 'owner'>[]) {
  return ({ subject }: RoutePolicyInput) => {
    const role = roleOf(subject)
    if (role === 'owner' || (role !== null && admitted.includes(role))) return true
    return {
      allowed: false as const,
      reason:
        role === null
          ? refusalOf(subject, 'sign in to the panel')
          : `the role ${role} may not do this`,
    }
  }
}

/**
 * Whose requests a subject may see: `null` for every creator (the owner, a PM, a viewer), the person's own id for a
 * requester,
 * so a query adds `creator = <id>`. Anyone else sees nothing, which a caller reads as an empty answer.
 */
export function creatorScope(
  subject: RouteSubject | null | undefined,
): { all: true } | { creator: number } | { none: true } {
  const role = roleOf(subject)
  if (role === 'owner' || role === 'pm' || role === 'viewer') return { all: true }
  if (role === 'requester')
    return { creator: Number((subject as RouteSubject).id.slice('person:'.length)) }
  return { none: true }
}

/** Whether a record created by `creator` is one the subject may see. */
export function maySee(subject: RouteSubject | null | undefined, creator: number): boolean {
  const scope = creatorScope(subject)
  return 'all' in scope || ('creator' in scope && scope.creator === creator)
}

/**
 * The chat (#1815): the owner, or a `release_check` key in its scope, which `context.ts` makes a subject of its own
 * there (`key:<id>`) so its approvals are its own. What such a key may make the chat do is decided by each acting
 * tool (`chat-access.ts`), not by the route.
 */
export const chatPolicy = ({ subject }: RoutePolicyInput) => {
  if (subject?.id === 'owner') return true
  const keyed = subject as
    { id: string; machine?: { scope?: unknown }; refusal?: unknown } | null | undefined
  if (
    keyed &&
    /^key:\d+$/.test(keyed.id) &&
    keyed.machine?.scope === 'release_check' &&
    keyed.refusal === undefined
  )
    return true
  return { allowed: false as const, reason: refusalOf(subject, 'sign in to the panel') }
}
