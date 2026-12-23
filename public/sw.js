// The panel's service worker. It makes the panel installable and shows Web Push notifications.
// It caches nothing. Session changes go straight to the server and invalidate pending push checks.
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

// An uncontrolled tab can still invalidate a check through the same signal as the panel controls.
if (self.BroadcastChannel) {
  try {
    const channel = new self.BroadcastChannel('loopfactory-push-identity')
    channel.onmessage = (event) => {
      if (event.data === 'changed') session++
    }
  } catch {
    // Storage restrictions can disable this channel. Session requests are observed independently.
  }
}

// Observe the requests that change the session or its push registration, even if the page cannot message us.
// Invalidate before dispatch, and admit no checks under the old identity while a response is pending.
let changing = 0
self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  const changesIdentity =
    (request.method === 'POST' && /^\/api\/panel\/(login|logout)\/?$/.test(url.pathname)) ||
    (request.method === 'POST' &&
      /^\/api\/(panel|requests)\/push\/(subscribe|unsubscribe)\/?$/.test(url.pathname)) ||
    (request.method === 'GET' && /^\/api\/panel\/auth\/[^/]+\/callback\/?$/.test(url.pathname))
  if (!changesIdentity) return
  session++
  changing++
  event.respondWith(
    fetch(request).finally(() => {
      changing--
    }),
  )
})

// A tab outside this worker's control can change the cookie without a fetch event or a message.
// A successful status response alone cannot rule that out. No open tabs is safe for background pushes.
async function controlsAllWindows() {
  try {
    const controlled = await self.clients.matchAll({ type: 'window' })
    const ids = new Set(controlled.map((client) => client.id))
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    return windows.every((client) => client.id && ids.has(client.id))
  } catch {
    return false
  }
}

async function verified(data, started) {
  if (changing || started !== session) return false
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

// Account changes revoke all pending checks, even from a tab that closes before the
// server replies. Stealing the lock rejects request() but does not stop its callback,
// so only the caller may display anything.
async function authorized(data, started) {
  try {
    return await self.navigator.locks.request(
      'loopfactory-push-verification',
      { mode: 'shared' },
      async () =>
        (await controlsAllWindows()) &&
        (await verified(data, started)) &&
        (await verified(data, started)) &&
        (await controlsAllWindows()),
    )
  } catch {
    // A revoked or unavailable lock cannot authorize private notification text.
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
  if (
    !Number.isInteger(data?.subscriptionId) ||
    !(await authorized(data, started)) ||
    started !== session
  )
    return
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
  if ((await verified(data, started)) && (await controlsAllWindows()) && started === session) return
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
