import { z } from 'zod'
import type { Database } from '../db'
import { ownerAction, propose } from '../overlay/store'

const ids = z.array(z.number().int().positive()).max(100)
export const overlayRequest = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('propose'),
    reason: z.string().trim().min(1).max(2000),
    mode: z.enum(['trial', 'auto']),
    evidence: z.strictObject({ tasks: ids, findings: ids }),
    change: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({ action: z.enum(['apply', 'undo']), id: z.number().int().positive() }),
])

export async function changeOverlay(
  db: Database,
  name: string,
  input: z.infer<typeof overlayRequest>,
) {
  if (input.action === 'propose') {
    const { reason, mode, evidence, change } = input
    const row = await propose(db, name, { proposer: 'person', reason, mode, evidence, change })
    return { id: row.id, state: row.state }
  }
  await ownerAction(db, name, input.id, input.action)
  return { id: input.id }
}
