import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { enabledProviders } from '../../panel/oauth'

/** What a token sign-in is told: the shared token login is gone (#1756), whatever value it sends. */
export const TOKEN_LOGIN_REMOVED =
  'the panel token login was removed: sign in with the owner account, or send a machine key as a bearer'

/**
 * Whether the panel can sign anyone in, so the login page can say why it cannot (#1103), and which accounts it
 * offers as buttons. The owner signs in only with an account the environment names (#1756). It answers booleans
 * and names, never a credential.
 */
export const GET = route()
  .policy('public')
  .handler(async () => {
    const providers = enabledProviders()
    return { configured: providers.length > 0, providers }
  })
  .build()

/**
 * The old token sign-in. It signs nobody in and sets no cookie, whatever it is sent, so a caller still holding the
 * shared token learns why instead of getting a 404.
 */
export const POST = route()
  .policy('public')
  .body(z.object({ token: z.string().max(500) }).partial())
  .handler(async () =>
    Response.json({ error: 'login_refused', message: TOKEN_LOGIN_REMOVED }, { status: 401 }),
  )
  .build()
