// The panel's service worker. It makes the panel installable and shows Web Push notifications.
// No account identity or response is cached. Only OAuth callbacks need coordination.
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

// Token sign-in and logout take this same lock in the page, including uncontrolled tabs.
// OAuth changes the cookie on a navigation, before the returning page can run any code.
const sessionLock = 'loopfactory-push-session'
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (
    url.origin !== self.location.origin ||
    !/^\/api\/panel\/auth\/(github|google)\/callback$/.test(url.pathname)
  )
    return
  const signIn = async () => {
    for (const notification of await self.registration.getNotifications()) notification.close()
    return fetch(event.request)
  }
  event.respondWith(
    self.navigator.locks ? self.navigator.locks.request(sessionLock, signIn) : signIn(),
  )
})

function show(data) {
  return self.registration.showNotification(data.title || 'LoopFactory', {
    body: data.body || '',
    tag: data.tag || 'aifactory',
    icon: '/icon-192.png',
    data: { url: data.url || '/' },
  })
}

// A queued push carries no private text. A fresh session and the current device must
// still own the same subscription and be entitled to the item at display time.
async function display(reference) {
  if (!reference?.subscriptionId || !reference.identity || !self.navigator?.locks) return show({})
  let revoked = false
  let displayPending
  try {
    await self.navigator.locks.request(sessionLock, async () => {
      const device = await self.registration.pushManager.getSubscription()
      if (!device || revoked) return
      const response = await fetch('/api/requests', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
        body: JSON.stringify({
          push: 'display',
          subscriptionId: reference.subscriptionId,
          identity: reference.identity,
          device: device.toJSON(),
        }),
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok || revoked) return
      const data = await response.json()
      if (revoked || !data?.title || !data.url) return
      displayPending = show(data).then(async () => {
        if (!revoked) return
        const displayed = await self.registration.getNotifications({ tag: data.tag })
        for (const notification of displayed) notification.close()
      })
      await displayPending
    })
  } catch {
    // A revoked Web Lock rejects the request while its callback can still be running.
    revoked = true
    // Keep the worker alive to dismiss a platform display that was already submitted.
    await displayPending?.catch(() => undefined)
  }
}

self.addEventListener('push', (event) => {
  let reference
  try {
    reference = event.data?.json()
  } catch {
    reference = null
  }
  event.waitUntil(display(reference))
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
