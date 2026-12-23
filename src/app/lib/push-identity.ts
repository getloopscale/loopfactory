import type { PushBinding, PushStatus } from '../../shared/push'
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
export async function refreshPushIdentity(bindings: PushBinding[] = []) {
  if (!('serviceWorker' in navigator)) return
  const allowed = Array.isArray(bindings)
    ? bindings.filter(
        (b) => Number.isSafeInteger(b?.id) && b.id > 0 && typeof b.allRequests === 'boolean',
      )
    : []
  return invalidate(
    { type: 'push-session-changed', bindings: allowed },
    (data) => !allowed.some((b) => b.id === data?.binding && (!data.requiresPm || b.allRequests)),
  )
}

// saveSubscription serializes replacements for an endpoint and allocates a fresh serial id.
// A late response can retire older bindings, never a newer account's binding.
export function savedPushBinding(id: number, allRequests: boolean) {
  if (!Number.isSafeInteger(id) || id <= 0) return
  return invalidate(
    { type: 'push-binding-saved', id, allRequests },
    (data) =>
      data?.binding < id || (data?.binding === id && data.requiresPm && allRequests !== true),
  )
}

export function removedPushBinding(id: number) {
  if (!Number.isSafeInteger(id) || id <= 0) return
  return invalidate({ type: 'push-binding-removed', id }, (data) => data?.binding === id)
}

async function invalidate(message: object, revoked: (data: Notification['data']) => boolean) {
  if (!('serviceWorker' in navigator)) return
  try {
    const registration = await navigator.serviceWorker.ready
    try {
      registration.active?.postMessage(message)
    } catch {
      // An outgoing worker may already be redundant. Still close its notifications.
    }
    // Session and subscribe responses already identify the allowed bindings. Do not wait
    // for a second status request before closing another account's notifications.
    for (const notification of await registration.getNotifications()) {
      if (!revoked(notification.data)) continue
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
