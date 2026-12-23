// The panel's service worker. It makes the panel installable and shows Web Push notifications.
// It caches nothing and has no fetch handler, so every request, /api/ included, goes to the server.
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

// A queued push may outlive a session or a PM role. Never authorize its contents from cached identity.
let session = 0
self.addEventListener('message', (event) => {
  if (event.data?.type === 'push-session-changed') session++
})

async function showPush(event) {
  const started = session
  try {
    const data = event.data?.json()
    if (!Number.isInteger(data?.subscriptionId)) return
    const sub = await self.registration.pushManager.getSubscription()
    if (!sub) return
    const response = await fetch('/api/requests/push/status', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
      body: JSON.stringify(sub.toJSON()),
    })
    if (!response.ok) return
    const status = await response.json()
    if (
      started !== session ||
      status.id !== data.subscriptionId ||
      status.allRequests !== Boolean(data.allRequests)
    )
      return
    await self.registration.showNotification(data.title || 'LoopFactory', {
      body: data.body || '',
      tag: data.tag || 'aifactory',
      icon: '/icon-192.png',
      data: { url: data.url || '/', subscriptionId: status.id, allRequests: status.allRequests },
    })
  } catch {
    // A failed verification cannot authorize private text or invalidate a subscription.
  }
}

self.addEventListener('push', (event) => event.waitUntil(showPush(event)))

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
