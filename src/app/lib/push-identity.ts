import type { PushStatus } from '../../shared/push'
import { post } from './api'

/** The browser shares one endpoint across panel accounts. Only the authenticated server knows whose it is. */
export async function pushStatus(sub: PushSubscription): Promise<PushStatus> {
  const status = await post<PushStatus>('/api/requests/push/status', sub.toJSON())
  if (
    status?.id === null ||
    (status?.id !== null &&
      Number.isInteger(status?.id) &&
      typeof status?.allRequests === 'boolean')
  )
    return status
  throw new Error('Invalid notification status')
}

/** Never store an identity locally. Invalidate in-flight checks and close old notifications on account changes. */
export async function refreshPushIdentity(signedIn: boolean) {
  try {
    const registration = await navigator.serviceWorker?.getRegistration?.()
    if (!registration) return
    registration.active?.postMessage({ type: 'push-session-changed' })
    const notifications = await registration.getNotifications()
    if (!notifications.length) return
    let id: number | null = null
    let allRequests = false
    if (signedIn) {
      const sub = await registration.pushManager.getSubscription()
      const status = sub && (await pushStatus(sub).catch(() => null))
      if (status && status.id !== null) {
        id = status.id
        allRequests = status.allRequests
      }
    }
    for (const notification of notifications) {
      if (
        id === null ||
        notification.data?.subscriptionId !== id ||
        Boolean(notification.data?.allRequests) !== allRequests
      )
        notification.close()
    }
  } catch {
    // Notification access may be unavailable. The worker still verifies every incoming push.
  }
}
