import type { RoutePolicyInput } from 'loopzero/server/define'

import { gateShut } from '../self-deploy/gate'

/**
 * Only the signed-in owner. Everything under /api/panel uses it except the login itself. While a self-deploy holds
 * its gate (#1188) nobody is let through: production is running a build that is not accepted yet, and what the panel
 * changed then could be erased by the rollback's restore.
 */
export const ownerOnlyWith =
  (shut: () => boolean) =>
  ({ subject }: RoutePolicyInput) => {
    if (subject?.id !== 'owner') return { allowed: false as const, reason: 'sign in to the panel' }
    if (shut())
      return {
        allowed: false as const,
        reason:
          'production is being deployed; the panel is back once the release serves or is rolled back',
      }
    return true
  }

export const ownerOnly = ownerOnlyWith(() => gateShut())
