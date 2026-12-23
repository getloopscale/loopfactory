import type { PushStatus } from '../../shared/push'
import { post } from './api'

/** Only a successful response can establish a binding. A failed check never revokes a device. */
export async function pushStatus(sub: PushSubscription): Promise<PushStatus> {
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

/** No cached identity can grant permission. Invalidate in-flight checks and close old notifications. */
export async function refreshPushIdentity(signedIn: boolean) {
  if (!('serviceWorker' in navigator)) return
  try {
    const registration = await navigator.serviceWorker.ready
    try {
      registration.active?.postMessage({ type: 'push-session-changed' })
    } catch {
      // An outgoing worker may already be redundant. Still close its notifications.
    }
    const notifications = await registration.getNotifications()
    if (!notifications.length) return
    const sub = signedIn ? await registration.pushManager.getSubscription().catch(() => null) : null
    const status = sub ? await pushStatus(sub).catch(() => null) : null
    for (const notification of notifications) {
      if (
        !status?.subscribed ||
        notification.data?.binding !== status.id ||
        (notification.data.requiresPm && !status.allRequests)
      )
        notification.close()
    }
  } catch {
    // Notification management may be unavailable. Future pushes still require a fresh check.
  }
}
