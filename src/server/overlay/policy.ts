import { ActionRefused } from '../panel/actions'
import { z } from 'zod'
import { MAX_RUN_MINUTES, MIN_RUN_MINUTES } from '../../shared/panel'
import { roles } from '../../shared/repository-configuration'
import { skillRoles } from '../../shared/skills'
import type { Change } from '../../shared/overlay'

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0'))
const ids = z.array(z.number().int().positive()).max(100)
export const proposalSchema = z.strictObject({
  mode: z.enum(['trial', 'auto']),
  why: text(2000),
  evidence: z.strictObject({ tasks: ids, findings: ids }),
  change: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('instruction'), role: z.enum(roles), text: text(8000) }),
    z.strictObject({ kind: z.literal('addCheck'), name: text(40), command: text(600) }),
    z.strictObject({ kind: z.literal('enableSkill'), id: text(500), role: z.enum(skillRoles) }),
    z.strictObject({
      kind: z.literal('runLimit'),
      minutes: z.number().int().min(MIN_RUN_MINUTES).max(MAX_RUN_MINUTES),
    }),
    z.strictObject({ kind: z.literal('costLimit'), usd: z.number().min(0.01).max(1e6) }),
    z.strictObject({ kind: z.enum(['removeCheck', 'replaceCheck']), name: text(40) }),
    z.strictObject({
      kind: z.enum(['loosenGate', 'disableReview', 'widenEgress']),
      detail: text(500),
    }),
  ]),
})
// Check before decoding so even a mixed proposal names the forbidden operation.
export function parseProposal(input: unknown) {
  const value = input as { change?: { kind?: unknown } } | null
  for (const key of ['addFix', 'replaceFix', 'removeFix']) {
    if (
      value?.change?.kind === key ||
      [value, value?.change].some((v) => v && Object.hasOwn(v, key))
    )
      throw new ActionRefused(
        key + ' is forbidden. Only the owner can edit fixes in repository settings.',
      )
  }
  return proposalSchema.parse(input)
}
export function refusal(change: Change) {
  switch (change.kind) {
    case 'removeCheck':
    case 'replaceCheck':
      return 'Cannot remove or replace check ' + change.name
    case 'loosenGate':
      return 'An adjustment cannot loosen a gate'
    case 'disableReview':
      return 'An adjustment cannot disable review'
    case 'widenEgress':
      return 'An adjustment cannot widen approved egress'
    default:
      return null
  }
}
