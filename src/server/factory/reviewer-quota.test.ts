import { expect, it } from 'vitest'
import { activeQuotas } from './reviewer-quota'

const at = new Date('2026-12-24T12:34:00Z')
const stop = {
  harness: 'claude-code',
  at,
  resumesAt: '2026-12-27T20:00:00.000Z',
  resetsAt: 'Dec 27, 8pm (UTC)',
}

it('blocks only until the stored renewal instant, even when the display time differs', () => {
  const stops = [{ ...stop, resetsAt: 'Dec 28, 8pm (UTC)' }]
  expect(activeQuotas(stops, at).get(stop.harness)).toBe(stop.resumesAt)
  expect(activeQuotas(stops, new Date(stop.resumesAt)).size).toBe(0)
  expect(activeQuotas(stops, new Date('2026-12-28T10:00:00Z')).size).toBe(0)
})

it('reads legacy resets against the failure time without rolling them forward', () => {
  const stops = [{ ...stop, resumesAt: null }]
  expect(activeQuotas(stops, at).get(stop.harness)).toBe(stop.resumesAt)
  expect(activeQuotas(stops, new Date('2026-12-28T10:00:00Z')).size).toBe(0)
})

it('leaves agents eligible without a known renewal', () => {
  expect(activeQuotas([], at).size).toBe(0)
  expect(activeQuotas([{ ...stop, resumesAt: null, resetsAt: null }], at).size).toBe(0)
  expect(activeQuotas([{ ...stop, resumesAt: 'bad', resetsAt: 'unknown' }], at).size).toBe(0)
})
