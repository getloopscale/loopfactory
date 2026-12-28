import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { ActionRefused, requestChanges, requestWaitingChanges } from '../../../../panel/actions'
import { actionDeps, answerDeps, refusal } from '../../../../panel/deps'
import { ownerOnly } from '../../../../panel/policy'

export const POST = route()
  .policy(ownerOnly)
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .body(
    z.object({
      note: z.string().min(1).max(4000),
      questionId: z.number().int().positive().optional(),
      /** Acceptance ids of the task's plan the owner waives: the review no longer holds them (#1684). */
      waive: z.array(z.string().min(1).max(20)).max(30).optional(),
    }),
  )
  .handler(async ({ params, body }) => {
    try {
      if (body.questionId !== undefined) {
        if (body.waive?.length) {
          throw new ActionRefused(
            'an answer to a waiting question cannot waive acceptance: send the work back instead',
          )
        }
        return await requestWaitingChanges(answerDeps(), params.id, body.questionId, body.note)
      }
      return await requestChanges(actionDeps(), params.id, body.note, body.waive)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
