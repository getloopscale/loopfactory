import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { PERSON_ROLE_NAMES } from '../../../shared/panel'
import { getDb } from '../../db'
import {
  actorOf,
  addPerson,
  googleAccount,
  listPeople,
  refusal,
  resolveGithubLogin,
} from '../../panel/people'
import { ownerOnly } from '../../panel/policy'

/** The people the owner lets into the panel (#1192). */
export const GET = route()
  .policy(ownerOnly)
  .handler(async () => listPeople(getDb()))
  .build()

/**
 * Adds a person. A GitHub account is typed as a login and stored as the numeric id GitHub answers for it, never as
 * the login; a Google account is its address.
 */
export const POST = route()
  .policy(ownerOnly)
  .body(
    z.object({
      provider: z.enum(['github', 'google']),
      account: z.string().trim().min(1).max(320),
      role: z.enum(PERSON_ROLE_NAMES),
    }),
  )
  .handler(async ({ body, ctx }) => {
    try {
      const who =
        body.provider === 'github'
          ? await resolveGithubLogin(body.account)
          : { account: googleAccount(body.account), label: googleAccount(body.account) }
      return await addPerson(
        getDb(),
        { provider: body.provider, account: who.account, label: who.label, role: body.role },
        actorOf(ctx),
      )
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
