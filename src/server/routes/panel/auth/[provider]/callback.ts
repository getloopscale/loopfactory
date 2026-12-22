import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { finishSignIn, OAUTH_PROVIDERS } from '../../../../panel/oauth'

/**
 * Where GitHub or Google sends the browser back. Only an owner account, or a person on the owner's list (#1192),
 * gets the panel's session; anyone else lands on the login page with the error code. Public for the same reason as the start.
 */
export const GET = route()
  .policy('public')
  .params(z.object({ provider: z.enum(OAUTH_PROVIDERS) }))
  .handler(({ params, request }) => finishSignIn(params.provider, request))
  .build()
