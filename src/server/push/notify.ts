import { businessColumn, shipmentOf } from '../../shared/business-board'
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

type BoardItem = {
  id: number
  title: string
  stage: string
  createdAt: Date
  personId: number | null
  question: { id: number; answer: string | null; at: Date } | null
  release: { detail: unknown; at: Date } | null
}

export type BoardMessage = PushMessage & { personId: number | null }

export function boardMessage(item: BoardItem, origin: string): BoardMessage | null {
  const { stage, question, release } = item
  if (stage !== 'waiting' && stage !== 'released') return null
  const shipment = shipmentOf(release?.detail as Record<string, unknown> | undefined)
  const column = businessColumn(
    { stage, column: stage },
    { answered: question?.answer != null, shipped: shipment.shipped },
  )
  if (column !== 'needs_answer' && column !== 'live') return null
  const live = column === 'live'
  return {
    personId: item.personId,
    identity: `request:${item.id}:${live ? 'live' : 'question:' + (question?.id ?? 'waiting')}`,
    at: ((live ? release?.at : question?.at) ?? item.createdAt).toISOString(),
    payload: {
      title: live ? 'Live' : 'Needs your answer',
      body: live ? `${item.title} — ${shipment.versions.join(', ')}` : item.title,
      url: `${origin}/requests`,
      tag: `request-${item.id}`,
    },
  }
}

export function forPerson(
  messages: BoardMessage[],
  personId: number,
  allRequests: boolean,
): PushMessage[] {
  return messages.flatMap(({ personId: creator, ...message }) => {
    if (creator === personId) return [message]
    return allRequests ? [{ ...message, payload: { ...message.payload, requiresPm: true } }] : []
  })
}
