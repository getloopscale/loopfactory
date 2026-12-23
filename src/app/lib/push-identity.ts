/** Shared with sw.js. Wait for any display in progress, then dismiss it before changing
 * the session. No tab messages or persisted account identity are needed. */
export async function changePushIdentity<T>(change: () => Promise<T>): Promise<T> {
  return withPushSession(async () => {
    const registration = await navigator.serviceWorker?.getRegistration?.()
    for (const notification of (await registration?.getNotifications?.()) ?? [])
      notification.close()
    return change()
  })
}

export async function withPushSession<T>(run: () => Promise<T>): Promise<T> {
  // Match the worker's lock order. Losing either lock must leave the other
  // protecting a session change that the browser has already started.
  if (!navigator.locks) return run()
  return navigator.locks.request('loopfactory-push-session', async () => {
    let pending: Promise<T> | undefined
    try {
      return await navigator.locks.request('loopfactory-push-display', () => {
        pending = run()
        return pending
      })
    } finally {
      await pending
    }
  })
}
