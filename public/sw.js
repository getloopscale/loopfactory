// The panel's service worker. It makes the panel installable and shows Web Push notifications.
// Only opaque delivery receipts are cached. Never store an account identity or private content.
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

// Token sign-in and logout take this same lock in the page, including uncontrolled tabs.
// OAuth changes the cookie on a navigation, before the returning page can run any code.
const sessionLock = 'loopfactory-push-session'
const displayLock = 'loopfactory-push-display'

// The platform cannot cancel showNotification. Hold a second lock until its actual
// promise settles. If this inner lock is revoked, retain the outer session lock until
// the same promise settles. No session change steals either lock.
async function duringDisplay(run) {
  let pending
  try {
    return await self.navigator.locks.request(displayLock, () => {
      pending = run()
      return pending
    })
  } finally {
    await pending
  }
}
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
    self.navigator.locks
      ? self.navigator.locks.request(sessionLock, () => duringDisplay(signIn))
      : signIn(),
  )
})

function show(data, receipt) {
  return self.registration.showNotification(data.title || 'LoopFactory', {
    body: data.body || '',
    tag: data.tag || 'loopfactory',
    icon: '/icon-192.png',
    data: { url: data.url || '/', receipt },
  })
}

// Retry a transient response once here. If the network stays down the server
// retries the same delivery on a later pass, until it gets a display acknowledgement.
async function exchange(push, reference, device) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch('/api/requests', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
        body: JSON.stringify({ push, ...reference, device: device.toJSON() }),
        signal: AbortSignal.timeout(5000),
      })
      if (response.ok) return await response.json()
      if (response.status < 500 && ![408, 429].includes(response.status)) return
    } catch {
      // A timeout or a truncated response leaves the server's delivery pending.
    }
  }
}

// An opaque receipt can only suppress a second display. It never grants access to
// content. Keep it across worker restarts when the acknowledgement cannot get through.
const unconfirmed = new Set()
const confirmedStatus = 201
const fallbackReceipt = (key) => 'loopfactory-shown' + key
async function acknowledge(key, cache, reference, device) {
  const result = await exchange('ack', reference, device)
  if (!result?.ok) return
  unconfirmed.delete(key)
  await cache.delete(key).catch(() => false)
  await self.caches.delete(fallbackReceipt(key)).catch(() => false)
}

// A queued push carries no private text. A fresh session and the current device must
// still own the same subscription and be entitled to the item at display time.
async function display(input) {
  if (!Number.isSafeInteger(input?.subscriptionId) || !Number.isSafeInteger(input?.deliveryId))
    return show({})
  // Never consume a private delivery with a placeholder. A later pass can retry it.
  if (typeof self.navigator?.locks?.request !== 'function' || !self.caches) return
  const reference = { subscriptionId: input.subscriptionId, deliveryId: input.deliveryId }
  const key = '/push-receipts/' + reference.subscriptionId + '/' + reference.deliveryId
  let revoked = false
  let displayPending
  const redeem = async () => {
    const device = await self.registration.pushManager.getSubscription()
    if (!device || revoked) return
    const cache = await self.caches.open('loopfactory-push-receipts')
    const displayed = await self.registration.getNotifications()
    // Older workers attached a receipt even to a generic fallback (which linked to /).
    const visible = displayed.find((notification) => notification.data?.receipt === key)
    // Legacy 200 entries could be written before display, so they cannot prove success.
    const received =
      (visible && visible.data.url !== '/') ||
      (await cache.match(key))?.status === confirmedStatus ||
      (await self.caches.has(fallbackReceipt(key)))
    if (unconfirmed.has(key) || received) return acknowledge(key, cache, reference, device)
    const data = await exchange('display', reference, device)
    if (revoked || !data?.title || !data.url || typeof data.body !== 'string' || !data.body.trim())
      return
    const publish = async () => {
      // Check storage before display. A pending entry is always safe to retry,
      // even if the platform rejects display and storage stops accepting writes.
      await cache.put(key, new Response(null, { status: 202 }))
      if (revoked) return
      await show(data, key)
      unconfirmed.add(key)
      try {
        await cache.put(key, new Response(null, { status: confirmedStatus }))
      } catch {
        // If replacing the entry fails, the existence of an empty named cache
        // records success across restarts. Still attempt the server ack if both fail.
        await self.caches.open(fallbackReceipt(key)).catch(() => undefined)
      }
      if (revoked) {
        const displayed = await self.registration.getNotifications({ tag: data.tag })
        for (const notification of displayed) notification.close()
      }
      await acknowledge(key, cache, reference, device)
    }
    displayPending = publish()
    await displayPending
  }
  try {
    await self.navigator.locks.request(sessionLock, () => duringDisplay(redeem))
  } catch {
    // A revoked Web Lock rejects the request while its callback can still be running.
    revoked = true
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
