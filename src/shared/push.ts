/** What the panel's push routes answer. No private key ever appears in these. */
export type PushKey = { configured: false } | { configured: true; publicKey: string }

export type PushDevice = {
  id: number
  label: string
  createdAt: string
  lastSuccessAt: string | null
}

export type PushDevices = { configured: boolean; devices: PushDevice[] }

/** What a browser's `PushSubscription.toJSON()` holds, as the subscribe route takes it. */
export type PushSubscribeBody = {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/** The notification the worker shows. */
export type PushPayload = {
  title: string
  body: string
  url: string
  tag: string
  /**
   * Whom it is for (`recipientOf`): `owner`, or `person:<id>` (#1196). The worker shows what it says only while the
   * browser is signed in as that one (`pushAs` of `/api/panel/me`), and a notice with nothing of it otherwise.
   */
  for?: string
}

/** The recipient a push names, and the `pushAs` the panel says the browser is signed in as (#1196). */
export const recipientOf = (person: number | null) =>
  person === null ? 'owner' : `person:${person}`

/**
 * What the business board's push route answers a person (#1196): the key to subscribe with, and a PM's choice of
 * pushes for every request, not only their own (always false for a requester).
 */
export type BoardPush = { key: PushKey; everyRequest: boolean }
