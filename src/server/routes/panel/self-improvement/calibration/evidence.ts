import { route } from 'loopzero/server/define'
import { z } from 'zod'

import type { CalibrationEvidence } from '../../../../../shared/panel'
import { getDb } from '../../../../db'
import { ownerOnly } from '../../../../panel/policy'
import { evidenceOf } from '../../../../scoring/calibration-store'
import { SCORER_KEYS } from '../../../../scoring/scorers'

export const EvidenceQuery = z.object({
  runId: z.coerce.number().int().positive(),
  scorer: z.enum(SCORER_KEYS),
})

/** What a scorer's judge reads of one pass, for the owner to read before labelling it (#1235). */
export const GET = route()
  .policy(ownerOnly)
  .query(EvidenceQuery)
  .handler(async ({ query }): Promise<CalibrationEvidence | Response> => {
    const message = await evidenceOf(getDb(), query.runId, query.scorer)
    if (message === undefined) {
      return Response.json(
        { error: 'no_steps', message: 'the pass kept no steps to read' },
        { status: 404 },
      )
    }
    return { message }
  })
  .build()
