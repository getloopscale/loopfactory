import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { PERSON_ROLE_NAMES } from '../../../../shared/panel'
import { getDb } from '../../../db'
import { actorOf, changeRole, refusal, removePerson } from '../../../panel/people'
import { ownerOnly } from '../../../panel/policy'

const params = z.object({ id: z.coerce.number().int().positive() })

/** Gives a person another role; it counts at their next request. */
export const PATCH = route()
  .policy(ownerOnly)
  .params(params)
  .body(z.object({ role: z.enum(PERSON_ROLE_NAMES) }))
  .handler(async ({ params, body, ctx }) => {
    try {
      return await changeRole(getDb(), params.id, body.role, actorOf(ctx))
    } catch (error) {
      return refusal(error)
    }
  })
  .build()

/** Removes a person; their session is refused at its next request. */
export const DELETE = route()
  .policy(ownerOnly)
  .params(params)
  .handler(async ({ params, ctx }) => {
    try {
      await removePerson(getDb(), params.id, actorOf(ctx))
      return { ok: true }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
