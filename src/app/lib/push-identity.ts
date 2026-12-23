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

function identityChannel() {
  try {
    return new BroadcastChannel('loopfactory-push-identity')
  } catch {
    // A restored or refocused tab also checks directly with the server.
    return null
  }
}

/** The signal carries no identity. Each tab checks its own current session. */
export function watchPushIdentity(recheck: () => void) {
  const channel = identityChannel()
  if (channel) channel.onmessage = recheck
  const visible = () => {
    if (!document.hidden) recheck()
  }
  document.addEventListener('visibilitychange', visible)
  window.addEventListener('pageshow', recheck)
  window.addEventListener('focus', recheck)
  return () => {
    channel?.close()
    document.removeEventListener('visibilitychange', visible)
    window.removeEventListener('pageshow', recheck)
    window.removeEventListener('focus', recheck)
  }
}

async function currentStatus(registration: ServiceWorkerRegistration): Promise<PushStatus> {
  try {
    const sub = await registration.pushManager.getSubscription()
    if (sub) return await pushStatus(sub)
  } catch {
    // Unverifiable notifications must close. Keep the subscription for the next check.
  }
  return { id: null }
}

/** Never store an identity locally. Invalidate in-flight checks and close old notifications on account changes. */
export async function refreshPushIdentity(signedIn: boolean) {
  const channel = identityChannel()
  try {
    channel?.postMessage('changed')
  } catch {
    // Local cleanup is independent of delivery to other tabs.
  } finally {
    channel?.close()
  }
  // Reject outstanding worker authorizations before taking the notification snapshot.
  // This also reaches a worker when neither postMessage nor BroadcastChannel works.
  try {
    await navigator.locks?.request(
      'loopfactory-push-verification',
      { steal: true },
      () => undefined,
    )
  } catch {
    // Keep invalidating via the active worker and closing already visible notifications.
  }
  const registration = await pushRegistration()
  if (!registration) return
  try {
    await registration.active?.postMessage({ type: 'push-session-changed' })
  } catch {
    // The worker also rechecks after display. Continue with already visible notifications.
  }
  let notifications: Notification[]
  try {
    notifications = await registration
      .getNotifications()
      .catch(() => registration.getNotifications())
  } catch {
    return
  }
  if (!notifications.length) return
  const status: PushStatus = signedIn ? await currentStatus(registration) : { id: null }
  for (const notification of notifications) {
    if (
      status.id !== null &&
      notification.data?.subscriptionId === status.id &&
      Boolean(notification.data?.allRequests) === status.allRequests
    )
      continue
    try {
      notification.close()
    } catch {
      // A stale handle must not prevent closing the remaining notifications.
    }
  }
}

async function pushRegistration() {
  try {
    const workers = navigator.serviceWorker
    if (!workers) return
    return await workers.getRegistration?.().catch(() => workers.ready)
  } catch {
    // Service worker access itself can be unavailable.
    return undefined
  }
}
