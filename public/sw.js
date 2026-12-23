// The panel's service worker. It makes the panel installable and shows Web Push notifications.
// It caches nothing and has no fetch handler, so every request, /api/ included, goes to the server.
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

// Invalidate a pending check even when two people sign in with the same role.
// Never trust a cached account, including one left behind by a failed cache write or deletion.
let session = 0
self.addEventListener('message', (event) => {
  if (event.data?.type === 'push-session-changed') session++
})

async function authorized(data) {
  // Also bound a stalled browser lookup, including in workers without AbortSignal.timeout.
  let timer
  try {
    return await Promise.race([
      verify(data),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), 5000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function verify(data) {
  if (!Number.isSafeInteger(data?.binding) || data.binding <= 0) return false
  try {
    const sub = await self.registration.pushManager.getSubscription()
    if (!sub) return false
    const response = await fetch('/api/requests/push/status', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: self.AbortSignal?.timeout?.(5000),
      headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
      body: JSON.stringify(sub.toJSON()),
    })
    if (!response.ok) return false
    const status = await response.json()
    return (
      status.subscribed === true &&
      status.id === data.binding &&
      typeof status.allRequests === 'boolean' &&
      (!data.requiresPm || status.allRequests)
    )
  } catch {
    return false
  }
}

async function show(data) {
  const before = session
  const verified = await authorized(data)
  // Web Push requires a visible notification. Never use even a protected tag or link on failure.
  const safe = verified && before === session ? data : {}
  await self.registration.showNotification(safe.title || 'LoopFactory', {
    body: safe.body || '',
    tag: safe.tag || 'aifactory',
    icon: '/icon-192.png',
    data: { url: safe.url || '/', binding: safe.binding, requiresPm: safe.requiresPm },
  })
  if (verified && before !== session) {
    for (const notification of await self.registration.getNotifications({ tag: data.tag })) {
      if (notification.data?.binding !== data.binding) continue
      try {
        notification.close()
      } catch {
        // The page may already have closed this one. Still close the rest.
      }
    }
  }
}

self.addEventListener('push', (event) => {
  let data
  try {
    data = event.data?.json()
  } catch {
    data = {}
  }
  event.waitUntil(show(data))
})

// Focus a window already on the link, or open one. Never navigate a window holding a draft.
async function openNotification(data) {
  const before = session
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const url = (await authorized(data)) && before === session ? data.url : '/'
  const target = new URL(url, self.location.origin).href
  for (const w of windows) {
    if (w.url === target && 'focus' in w) return w.focus()
  }
  return self.clients.openWindow(url)
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(openNotification(event.notification.data))
})
