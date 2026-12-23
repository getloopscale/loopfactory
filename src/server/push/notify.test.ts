import { describe, expect, it } from 'vitest'

import type { AssistProviderRefusal, InboxItem } from '../../shared/panel'

import { alertIdentity, departed, newMessages, requestMessage } from './notify'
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

describe('business request messages', () => {
  const at = new Date()
  const request = {
    id: 3,
    title: 'Export',
    created: at,
    stage: 'waiting',
    asked: { id: 9, at, answer: null },
    release: null,
  }
  it('distinguishes outstanding questions and skips stored answers', () => {
    const first = requestMessage(request, ORIGIN)
    expect(first?.payload).toMatchObject({
      title: 'Needs your answer',
      body: 'Export',
      url: ORIGIN + '/requests',
    })
    expect(
      requestMessage({ ...request, asked: { ...request.asked, answer: 'yes' } }, ORIGIN),
    ).toBeUndefined()
    expect(
      requestMessage({ ...request, asked: { ...request.asked, id: 10 } }, ORIGIN)?.identity,
    ).not.toBe(first?.identity)
    expect(requestMessage({ ...request, stage: 'done' }, ORIGIN)).toBeUndefined()
  })
  it('names only shipped versions and ignores incomplete or unrelated publications', () => {
    const live = (detail: unknown) =>
      requestMessage({ ...request, stage: 'released', release: { at, detail } }, ORIGIN)
    expect(live({ tag: 'v1' })?.payload).toMatchObject({ title: 'Live', body: 'Export — v1' })
    for (const detail of [
      { tag: 'v1', published: false },
      { tag: 'v1', publishing: true },
      { tag: 'v1', releaseError: 'failed' },
      { tag: 'unrelated@1.0.0' },
    ])
      expect(live(detail)).toBeUndefined()
    expect(live({ tag: 'a@1, b@2, c@3', versions: ['a@1', 'c@3'] })?.payload.body).toBe(
      'Export — a@1, c@3',
    )
  })
})
