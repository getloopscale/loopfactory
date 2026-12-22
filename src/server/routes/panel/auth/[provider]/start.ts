import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { OAUTH_PROVIDERS, startSignIn } from '../../../../panel/oauth'

/** Sends the browser to GitHub or Google. Public: the visitor has no session yet, signing in gives one. */
export const GET = route()
  .policy('public')
  .params(z.object({ provider: z.enum(OAUTH_PROVIDERS) }))
  .handler(({ params, request }) => startSignIn(params.provider, request))
  .build()
