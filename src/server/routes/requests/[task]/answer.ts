import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { answerRequest } from '../../../panel/business-board'
import { businessDeps, refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'

/** Answers the question a request waits on; a requester only on a request they created. */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ task: z.coerce.number().int().positive() }))
  .body(
    z.object({
      questionId: z.number().int().positive(),
      text: z.string().max(4_000),
      /** Deleted test files the owner waives with this answer (#1642). */
      waiveDeletedTests: z.array(z.string().min(1).max(500)).max(20).optional(),
      /** The owner's answer changes scope or acceptance: the reviewer holds the work against it (#1649). */
      changesAcceptance: z.boolean().optional(),
    }),
  )
  .handler(async ({ params, body, ctx }) => {
    try {
      const subject = (ctx as { subject?: RouteSubject }).subject
      return await answerRequest(
        businessDeps(),
        subject,
        params.task,
        body.questionId,
        body.text,
        undefined,
        body.waiveDeletedTests,
        body.changesAcceptance,
      )
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
