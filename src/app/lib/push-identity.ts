import type { PushStatus } from '../../shared/push'
import { post } from './api'

/** Only a successful response can establish a binding. A failed check never revokes a device. */
async function verify(manager: PushManager): Promise<PushStatus> {
  const sub = await manager.getSubscription()
  if (!sub) return { subscribed: false }
  const result = await post<PushStatus>('/api/requests/push/status', sub.toJSON())
  if (result?.subscribed === false) return result
  if (
    result?.subscribed === true &&
    Number.isSafeInteger(result.id) &&
    result.id > 0 &&
    typeof result.allRequests === 'boolean'
  )
    return result
  throw new Error('Invalid subscription status')
}

// Bound the whole check, including the browser lookup and reading the response body.
export async function pushStatus(manager: PushManager): Promise<PushStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      verify(manager),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Notification verification timed out')), 5000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** No cached identity can grant permission. Invalidate in-flight checks and close old notifications. */
export async function refreshPushIdentity() {
  if (!('serviceWorker' in navigator)) return
  try {
    const registration = await navigator.serviceWorker.ready
    try {
      registration.active?.postMessage({ type: 'push-session-changed' })
    } catch {
      // An outgoing worker may already be redundant. Still close its notifications.
    }
    // No existing notification is verified for the new session. Never wait for a network
    // or subscription lookup before hiding what the previous session displayed.
    for (const notification of await registration.getNotifications()) {
      try {
        notification.close()
      } catch {
        // One notification may have disappeared. Still close the rest.
      }
    }
  } catch {
    // Notification management may be unavailable. Future pushes still require a fresh check.
  }
}
