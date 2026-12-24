import { middleware } from 'loopzero/server/define'

export function redirectPlans(request: Request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return
  const match = /^\/plans(?:\/([1-9]\d*))?\/?$/.exec(new URL(request.url).pathname)
  if (match)
    return new Response(null, {
      status: 302,
      headers: { Location: match[1] ? '/requests?plan=' + match[1] : '/requests' },
    })
}
export default middleware().handle(redirectPlans).build()
