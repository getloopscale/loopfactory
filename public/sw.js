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

async function verified(data, started) {
  if (started !== session) return false
  try {
    const sub = await self.registration.pushManager.getSubscription()
    if (!sub) return false
    const response = await fetch('/api/requests/push/status', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
      body: JSON.stringify(sub.toJSON()),
    })
    if (!response.ok) return false
    const status = await response.json()
    return (
      started === session &&
      status.id === data.subscriptionId &&
      status.allRequests === Boolean(data.allRequests)
    )
  } catch {
    return false
  }
}

let display = 0
async function showPush(event) {
  const started = session
  let data
  try {
    data = event.data?.json()
  } catch {
    return
  }
  if (!Number.isInteger(data?.subscriptionId) || !(await verified(data, started))) return
  const tag = data.tag || 'aifactory'
  const displayId = ++display
  await self.registration.showNotification(data.title || 'LoopFactory', {
    body: data.body || '',
    tag,
    icon: '/icon-192.png',
    data: {
      url: data.url || '/',
      subscriptionId: data.subscriptionId,
      allRequests: Boolean(data.allRequests),
      displayId,
    },
  })
  // A sign-out can miss a notification still being created. Check again even if its message never arrived.
  if (await verified(data, started)) return
  const notifications = await self.registration
    .getNotifications({ tag })
    .catch(() => self.registration.getNotifications())
  for (const notification of notifications) {
    if (
      notification.data?.displayId === displayId &&
      notification.data.subscriptionId === data.subscriptionId
    )
      notification.close()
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
