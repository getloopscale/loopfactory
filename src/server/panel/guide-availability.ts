import { GUIDE_REFUSALS, outcome, type Facts, type Outcome } from '../factory/transitions'

import type { GuideRefusal, GuideView } from '../../shared/panel'

const CODES = Object.entries(GUIDE_REFUSALS) as [GuideRefusal, Outcome][]

/** Whether a message may guide the agent of this task, asked of `transitions.ts` and not decided again. */
export function guideAvailability(task: Facts): GuideView {
  const decided = outcome({ ...task, conversation: 'guide' }, 'conversation')
  if (decided.kind === 'action' && decided.action === 'guide_agent') return { available: true }
  if (decided.kind === 'action') return { available: false, reason: '' }
  // The code the panel translates (#1817); the English reason stays for a panel that does not know it.
  const why = CODES.find(
    ([, refusal]) => refusal.kind !== 'action' && refusal.reason === decided.reason,
  )?.[0]
  return { available: false, reason: decided.reason, ...(why ? { why } : {}) }
}
