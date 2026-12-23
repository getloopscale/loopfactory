import type { PushPayload } from '../../shared/push'
import type { BusinessCard } from '../../shared/business-board'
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

/** The columns of the business board a person is told about (#1196): their answer is needed, or the work is live. */
export const TOLD_COLUMNS = ['needs_answer', 'live'] as const
type ToldColumn = (typeof TOLD_COLUMNS)[number]

const isTold = (
  card: BusinessCard,
): card is BusinessCard & { taskId: number; column: ToldColumn } =>
  card.taskId !== null && (TOLD_COLUMNS as readonly string[]).includes(card.column)

/**
 * One entry of a request into a told column: `<task>:<column>:<since>` under `request:`, apart from the inbox's items.
 * `since` stays while the card stays and starts again on a return (`columnSince`), so a second question asked after
 * the first was answered, between two passes, is a new item, and the same entry seen again is not.
 */
export const requestIdentity = (card: { taskId: number; column: ToldColumn; since: string }) =>
  `request:${card.taskId}:${card.column}:${card.since}`

function requestMessage(
  card: BusinessCard & { taskId: number; column: ToldColumn },
  origin: string,
): PushMessage {
  const whose = card.mine ? 'Your request' : 'A request'
  const live = card.column === 'live'
  return {
    identity: requestIdentity(card),
    at: card.since,
    payload: {
      title: live ? `${whose} is live` : `${whose} needs your answer`,
      body:
        live && card.versions.length > 0
          ? `${card.title}: shipped in ${card.versions.join(', ')}`
          : card.title,
      url: `${origin}/requests`,
      tag: `request-${card.taskId}`,
    },
  }
}

/**
 * The messages to send one person's device, from the board cards they are told about and the identities the device
 * already got: one per request that entered "Needs your answer" or "Live" since. The caller picks the cards: only
 * the person's own requests, or every one for a PM who chose so.
 */
export function boardMessages(
  cards: BusinessCard[],
  delivered: string[],
  origin: string,
): PushMessage[] {
  const seen = new Set(delivered)
  const out = new Map<string, PushMessage>()
  for (const card of cards) {
    if (!isTold(card)) continue
    const message = requestMessage(card, origin)
    if (!seen.has(message.identity) && !out.has(message.identity))
      out.set(message.identity, message)
  }
  return [...out.values()]
}

/** The identities a person's device got whose request left that column: a return is a new item. */
export function boardDeparted(cards: BusinessCard[], delivered: string[]): string[] {
  const present = new Set(cards.filter(isTold).map(requestIdentity))
  return delivered.filter((identity) => !present.has(identity))
}

/** The board cards a person hears about: their own, or every one for a PM who chose every request. */
export function cardsFor(
  cards: BusinessCard[],
  person: { role: 'requester' | 'pm'; pushEveryRequest: boolean },
): BusinessCard[] {
  const every = person.role === 'pm' && person.pushEveryRequest
  return cards.filter((card) => card.mine || every)
}
