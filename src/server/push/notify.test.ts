import { describe, expect, it } from 'vitest'

import type { BusinessCard } from '../../shared/business-board'
import type { AssistProviderRefusal, InboxItem } from '../../shared/panel'

import {
  alertIdentity,
  boardDeparted,
  boardMessages,
  cardsFor,
  departed,
  newMessages,
} from './notify'
import { testMessage } from './pass'

const item = (id: number, kind: InboxItem['kind'], at: string, summary = 's'): InboxItem =>
  ({ task: { id }, kind, summary, at }) as InboxItem
const ORIGIN = 'https://panel.example'

describe('newMessages', () => {
  it('sends a new item with its summary and a link to the task', () => {
    const out = newMessages(
      [item(7, 'question', '2026-01-01T00:00:00.000Z', 'Which db?')],
      [],
      ORIGIN,
    )
    expect(out).toHaveLength(1)
    expect(out[0].identity).toBe('7:question')
    expect(out[0].payload.body).toBe('Which db?')
    expect(out[0].payload.url).toBe('https://panel.example/tasks/7')
    expect(out[0].payload.tag).toBe('task-7')
  })

  it('sends nothing for an item already sent', () => {
    const at = '2026-01-01T00:00:00.000Z'
    expect(newMessages([item(7, 'question', at)], ['7:question'], ORIGIN)).toEqual([])
  })

  it('sends nothing for an item that stays while its time moves', () => {
    const later = '2026-01-02T00:00:00.000Z'
    expect(newMessages([item(7, 'review', later)], ['7:review'], ORIGIN)).toEqual([])
  })

  it('sends an item that left and came back, once the departure was forgotten', () => {
    const delivered = ['7:question']
    const gone = departed([], delivered)
    expect(gone).toEqual(['7:question'])
    const remaining = delivered.filter((d) => !gone.includes(d))
    expect(
      newMessages([item(7, 'question', '2026-01-02T00:00:00.000Z')], remaining, ORIGIN),
    ).toHaveLength(1)
  })

  it('keeps what is still in the inbox', () => {
    expect(departed([item(7, 'question', 'x')], ['7:question', '8:failed'])).toEqual(['8:failed'])
  })

  it('sends one message for two items of the same identity', () => {
    const at = '2026-01-01T00:00:00.000Z'
    expect(
      newMessages([item(1, 'main_red', at), item(1, 'main_red', at)], [], ORIGIN),
    ).toHaveLength(1)
  })
})

describe('a refused key of the assistants (#1137)', () => {
  const refused: AssistProviderRefusal = {
    provider: 'openrouter',
    reason: 'auth',
    since: '2026-12-12T08:00:00.000Z',
    lastAt: '2026-12-15T08:00:00.000Z',
    assistants: [],
  }

  it('is sent once, with no task, leading to the health page', () => {
    const out = newMessages([], [], ORIGIN, [refused])
    expect(out).toEqual([
      {
        identity: 'assist:openrouter:auth',
        at: '2026-12-12T08:00:00.000Z',
        payload: expect.objectContaining({
          url: 'https://panel.example/health',
          tag: 'assist-openrouter',
        }),
      },
    ])
    expect(out[0].payload.body).toContain('openrouter refuses the key')
    expect(newMessages([], [alertIdentity(refused)], ORIGIN, [refused])).toEqual([])
    // However often it refuses again, its later time makes no new item.
    const later = { ...refused, lastAt: '2026-12-16T00:00:00.000Z' }
    expect(newMessages([], [alertIdentity(refused)], ORIGIN, [later])).toEqual([])
  })

  it('leaves once the provider answers, and a later refusal is sent again', () => {
    const delivered = [alertIdentity(refused), '7:question']
    expect(departed([item(7, 'question', 'x')], delivered, [refused])).toEqual([])
    const gone = departed([item(7, 'question', 'x')], delivered, [])
    expect(gone).toEqual(['assist:openrouter:auth'])
    const remaining = delivered.filter((d) => !gone.includes(d))
    expect(newMessages([], remaining, ORIGIN, [refused])).toHaveLength(1)
  })

  it('is one item per provider, beside the tasks', () => {
    const other = { ...refused, provider: 'anthropic' }
    const out = newMessages([item(7, 'failed', '2026-01-01T00:00:00.000Z')], [], ORIGIN, [
      refused,
      other,
      refused,
    ])
    expect(out.map((m) => m.identity)).toEqual([
      '7:failed',
      'assist:openrouter:auth',
      'assist:anthropic:auth',
    ])
  })
})

describe('testMessage', () => {
  it('is titled LoopFactory and links to the panel', () => {
    expect(testMessage(ORIGIN)).toEqual({
      title: 'LoopFactory',
      body: 'Notifications are on for this device.',
      url: ORIGIN,
      tag: 'push-test',
    })
  })
})

const card = (over: Partial<BusinessCard>): BusinessCard =>
  ({
    taskId: 4,
    title: 'Export to CSV',
    column: 'needs_answer',
    since: '2026-01-01T00:00:00.000Z',
    versions: [],
    mine: true,
    ...over,
  }) as BusinessCard

describe('boardMessages (#1196)', () => {
  it('tells a request that needs an answer and one that is live, naming the version', () => {
    const out = boardMessages(
      [card({}), card({ taskId: 5, column: 'live', versions: ['v1.4.0'] })],
      [],
      ORIGIN,
    )
    expect(out.map((m) => m.identity)).toEqual([
      'request:4:needs_answer:2026-01-01T00:00:00.000Z',
      'request:5:live:2026-01-01T00:00:00.000Z',
    ])
    expect(out[0].payload).toEqual({
      title: 'Your request needs your answer',
      body: 'Export to CSV',
      url: 'https://panel.example/requests',
      tag: 'request-4',
    })
    expect(out[1].payload.title).toBe('Your request is live')
    expect(out[1].payload.body).toBe('Export to CSV: shipped in v1.4.0')
  })

  it('tells nothing of the other columns, of a request with no task, or of what the device got', () => {
    expect(
      boardMessages(
        [
          card({ column: 'being_built' }),
          card({ column: 'queued', taskId: null }),
          card({ taskId: 6 }),
        ],
        ['request:6:needs_answer:2026-01-01T00:00:00.000Z'],
        ORIGIN,
      ),
    ).toEqual([])
  })

  it('says a request is not the PM’s own when it is not', () => {
    expect(boardMessages([card({ mine: false })], [], ORIGIN)[0].payload.title).toBe(
      'A request needs your answer',
    )
  })

  it('tells a request that left and came back between two passes, and not the same entry twice', () => {
    const first = boardMessages([card({})], [], ORIGIN)
    const delivered = first.map((m) => m.identity)
    expect(boardMessages([card({})], delivered, ORIGIN)).toEqual([])
    // Answered, then a second question before the next pass: the column is the same, its entry is not.
    const again = boardMessages([card({ since: '2026-01-02T00:00:00.000Z' })], delivered, ORIGIN)
    expect(again).toHaveLength(1)
    expect(boardDeparted([card({ since: '2026-01-02T00:00:00.000Z' })], delivered)).toEqual(
      delivered,
    )
  })

  it('forgets a request that left its column, so a return is told again', () => {
    const delivered = [
      'request:4:needs_answer:2026-01-01T00:00:00.000Z',
      'request:5:live:2026-01-01T00:00:00.000Z',
    ]
    expect(boardDeparted([card({ taskId: 5, column: 'live' })], delivered)).toEqual([
      'request:4:needs_answer:2026-01-01T00:00:00.000Z',
    ])
    expect(
      boardDeparted(
        [card({ column: 'being_built' })],
        ['request:4:needs_answer:2026-01-01T00:00:00.000Z'],
      ),
    ).toEqual(['request:4:needs_answer:2026-01-01T00:00:00.000Z'])
  })
})

describe('cardsFor (#1196)', () => {
  const cards = [card({ taskId: 1 }), card({ taskId: 2, mine: false })]
  it('gives a person only their own requests', () => {
    expect(
      cardsFor(cards, { role: 'requester', pushEveryRequest: false }).map((c) => c.taskId),
    ).toEqual([1])
    expect(cardsFor(cards, { role: 'pm', pushEveryRequest: false }).map((c) => c.taskId)).toEqual([
      1,
    ])
  })
  it('gives a PM who chose so every request, and never a requester', () => {
    expect(cardsFor(cards, { role: 'pm', pushEveryRequest: true }).map((c) => c.taskId)).toEqual([
      1, 2,
    ])
    expect(
      cardsFor(cards, { role: 'requester', pushEveryRequest: true }).map((c) => c.taskId),
    ).toEqual([1])
  })
})
