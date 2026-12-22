import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { enabledProviders } from '../../panel/oauth'
import { login, loginConfigured } from '../../panel/session'

/**
 * Every caller counts as one client. The handler gets no socket address, and a forwarded header is
 * whatever the caller typed, so keying on it would let a caller skip the limit by changing it (#825).
 * Wrong guesses from anyone share one budget; the right token always signs in.
 */
const CLIENT = 'panel'

/**
 * Whether the panel can sign anyone in, so the login page can say why it cannot before a token is
 * typed (#1103), and which providers it may offer as buttons. It answers booleans and names, never a
 * credential.
 */
export const GET = route()
  .policy('public')
  .handler(async () => ({ configured: loginConfigured(), providers: enabledProviders() }))
  .build()

export const POST = route()
  // Nobody is signed in yet; the token in the body is what proves the owner.
  .policy('public')
  .body(z.object({ token: z.string().min(1).max(500) }))
  .handler(async ({ body }) => {
    const outcome = await login(body.token, CLIENT)
    if (!outcome.ok) {
      return Response.json(
        { error: 'login_refused', message: outcome.reason },
        { status: outcome.status },
      )
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: new Headers([...outcome.headers.entries(), ['content-type', 'application/json']]),
    })
  })
  .build()
