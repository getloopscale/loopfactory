import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { requestChanges, requestWaitingChanges } from '../../../../panel/actions'
import { actionDeps, answerDeps, refusal } from '../../../../panel/deps'
import { ownerOnly } from '../../../../panel/policy'

export const POST = route()
  .policy(ownerOnly)
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .body(
    z.object({
      note: z.string().min(1).max(4000),
      questionId: z.number().int().positive().optional(),
    }),
  )
  .handler(async ({ params, body }) => {
    try {
      if (body.questionId !== undefined) {
        return await requestWaitingChanges(answerDeps(), params.id, body.questionId, body.note)
      }
      return await requestChanges(actionDeps(), params.id, body.note)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
