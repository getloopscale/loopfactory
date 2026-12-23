// The panel's service worker. It makes the panel installable and shows Web Push notifications.
// It caches no response and has no fetch handler, so every request, /api/ included, goes to the server.
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

// Whom the browser is signed in as, written by the panel (src/app/lib/push-identity.ts names the same cache and key).
const SIGNED_IN_CACHE = 'loopfactory-push'
const SIGNED_IN_KEY = '/push-signed-in'

async function signedInAs() {
  try {
    const cache = await caches.open(SIGNED_IN_CACHE)
    const answer = await cache.match(SIGNED_IN_KEY)
    return answer ? await answer.text() : null
  } catch {
    return null
  }
}

// A notification per task: the tag makes a second one for the same task replace the first. A push shows its content
// only while the browser is signed in as the one it names (#1196): after another sign-in, or a sign-out, it shows a
// notice with nothing of it, since a browser must show something for every push.
self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = {}
  }
  event.waitUntil(
    signedInAs().then((who) => {
      if (!data.for || who !== data.for) {
        return self.registration.showNotification('LoopFactory', {
          body: 'Sign in to see this notification.',
          tag: 'aifactory',
          icon: '/icon-192.png',
          data: { url: '/' },
        })
      }
      return self.registration.showNotification(data.title || 'LoopFactory', {
        body: data.body || '',
        tag: data.tag || 'aifactory',
        icon: '/icon-192.png',
        data: { url: data.url || '/' },
      })
    }),
  )
})

// Focus a window already on the link, or open one. Another window is never navigated: it may hold a draft.
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.url) || '/'
  const target = new URL(url, self.location.origin).href
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const w of windows) {
        if (w.url === target && 'focus' in w) return w.focus()
      }
      return self.clients.openWindow(url)
    }),
  )
})
