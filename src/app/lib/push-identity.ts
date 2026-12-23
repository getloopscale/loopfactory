/**
 * Whom this browser is signed in as, kept where the service worker reads it (#1196). The worker shows a push's
 * content only when the push names this one (`for`, `recipientOf`), and a notice with nothing of it otherwise, so a
 * browser another sign-in took shows nothing of the previous one's, whatever the server could be asked. Cache Storage
 * is the one store both the page and the worker reach; `public/sw.js` names the same cache and key.
 */
export const SIGNED_IN_CACHE = 'loopfactory-push'
export const SIGNED_IN_KEY = '/push-signed-in'

/** Records `pushAs` (null when nobody is signed in). A browser without Cache Storage keeps nothing, and shows nothing. */
export async function rememberSignedIn(pushAs: string | null): Promise<void> {
  if (typeof caches === 'undefined') return
  try {
    const cache = await caches.open(SIGNED_IN_CACHE)
    if (pushAs === null) await cache.delete(SIGNED_IN_KEY)
    else await cache.put(SIGNED_IN_KEY, new Response(pushAs))
  } catch {
    // A store that refuses keeps the last one: a push for another then shows no content, the safe side.
  }
}
