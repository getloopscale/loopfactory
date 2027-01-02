import { route } from 'loopzero/server/define'
import { z } from 'zod'

import type { CalibrationEvidence } from '../../../../../shared/panel'
import { getDb } from '../../../../db'
import { actionDeps } from '../../../../panel/deps'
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
    // The change of the pass a task-compliance judge reads is read the way the judge reads it (#2041).
    const readChange =
      query.scorer === 'task_compliance'
        ? async (repository: string, from: string, sha: string) => {
            const { github, api } = actionDeps()
            const { token } = await github.installationToken(repository)
            return api.comparedChange(repository, token, from, sha)
          }
        : undefined
    const message = await evidenceOf(getDb(), query.runId, query.scorer, readChange)
    if (message === undefined) {
      return Response.json(
        { error: 'no_steps', message: 'the pass kept no steps to read' },
        { status: 404 },
      )
    }
    return { message }
  })
  .build()
