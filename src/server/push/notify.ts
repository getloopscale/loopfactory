import type { PushPayload } from '../../shared/push'
import type { AssistProviderRefusal, InboxItem } from '../../shared/panel'

export type PushMessage = { identity: string; at: string; payload: PushPayload }

export const identityOf = (item: Pick<InboxItem, 'kind'> & { task: { id: number } }) =>
  `${item.task.id}:${item.kind}`

const TITLES: Record<InboxItem['kind'], string> = {
  question: 'A task asks a question',
  review: 'A pull request waits for review',
  handoff: 'A task needs a person',
  failed: 'A task failed',
  main_red: 'The default branch went red',
}

/** An assistant whose key a provider refuses is one item per provider, however often it refused (#1137). */
export const alertIdentity = (alert: Pick<AssistProviderRefusal, 'provider' | 'reason'>) =>
  `assist:${alert.provider}:${alert.reason}`

/** The message of a refused key: it belongs to no task, so it leads to the health page. */
function alertMessage(alert: AssistProviderRefusal, origin: string): PushMessage {
  return {
    identity: alertIdentity(alert),
    at: alert.since,
    payload: {
      title: "An assistant's key is refused",
      body: `${alert.provider} refuses the key of the assistants that run on it, so they fail until it is replaced.`,
      url: `${origin}/health`,
      tag: `assist-${alert.provider}`,
    },
  }
}

/**
 * The messages to send for one device, from the inbox now and the identities that device already got: one per
 * new identity. An item's time (`at`, the latest stage event of its task) moves while the item stays, so it is
 * never what makes an item new: an item is new when its identity is not among those the device holds. The
 * inbox's alerts (`alerts`) are items the same way.
 */
export function newMessages(
  inbox: InboxItem[],
  delivered: string[],
  origin: string,
  alerts: AssistProviderRefusal[] = [],
): PushMessage[] {
  const seen = new Set(delivered)
  const out = new Map<string, PushMessage>()
  for (const item of inbox) {
    const identity = identityOf(item)
    if (seen.has(identity) || out.has(identity)) continue
    out.set(identity, {
      identity,
      at: item.at,
      payload: {
        title: TITLES[item.kind],
        body: item.summary,
        url: `${origin}/tasks/${item.task.id}`,
        tag: `task-${item.task.id}`,
      },
    })
  }
  for (const alert of alerts) {
    const message = alertMessage(alert, origin)
    if (!seen.has(message.identity) && !out.has(message.identity))
      out.set(message.identity, message)
  }
  return [...out.values()]
}

/** The identities a device got that are no longer in the inbox: forgetting them makes a return a new item. */
export function departed(
  inbox: InboxItem[],
  delivered: string[],
  alerts: AssistProviderRefusal[] = [],
): string[] {
  const present = new Set([...inbox.map(identityOf), ...alerts.map(alertIdentity)])
  return delivered.filter((identity) => !present.has(identity))
}

export type RequestItem = {
  taskId: number
  personId: number | null
  title: string
  at: string
  questionId: number | null
  versions: string[]
}

export function requestMessages(
  items: RequestItem[],
  personId: number,
  all: boolean,
  origin: string,
): PushMessage[] {
  return items
    .filter((item) => all || item.personId === personId)
    .map((item) => {
      const live = item.versions.length > 0
      return {
        identity: `request:${item.taskId}:${live ? 'live' : 'answer:' + item.questionId}`,
        at: item.at,
        payload: {
          title: live ? 'Live' : 'Needs your answer',
          body: live ? `${item.title} — ${item.versions.join(', ')}` : item.title,
          url: `${origin}/requests`,
          tag: `request-${item.taskId}`,
        },
      }
    })
}
