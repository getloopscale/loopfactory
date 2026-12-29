import { expect, it, vi } from 'vitest'
import { claudeCost } from './claude-cost'

it('prices input, cache writes, cache reads and output at the model rates', () => {
  const usage = {
    input_tokens: 100_000,
    cache_creation_input_tokens: 200_000,
    cache_read_input_tokens: 1_000_000,
    output_tokens: 50_000,
  }
  // 0.1 M input, 0.2 M written at 1.25 times input, 1 M read and 0.05 M output.
  expect(claudeCost('claude-sonnet-5-5', usage)).toBeCloseTo(0.2 + 0.5 + 0.2 + 0.5, 8)
  expect(claudeCost('claude-opus-5-5', usage)).toBeCloseTo(0.4 + 1 + 0.2 + 1, 8)
  expect(claudeCost('claude-fable-5-1', usage)).toBeCloseTo(1 + 2.5 + 0.25 + 2.5, 8)
})

it('prices a cache write of an hour at twice the input rate', () => {
  const usage = {
    input_tokens: 0,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 },
  }
  expect(claudeCost('claude-sonnet-5-5', usage)).toBeCloseTo(4, 8)
})

it('distinguishes measured zero use from missing or impossible counts', () => {
  const model = 'claude-sonnet-5-5'
  expect(claudeCost(model, { input_tokens: 0, output_tokens: 0 })).toBe(0)
  expect(claudeCost(model, { input_tokens: 1 })).toBeUndefined()
  expect(claudeCost(model, { input_tokens: -1, output_tokens: 1 })).toBeUndefined()
  expect(
    claudeCost(model, {
      input_tokens: 1,
      cache_creation_input_tokens: 1,
      output_tokens: 1,
      cache_creation: { ephemeral_1h_input_tokens: 2 },
    }),
  ).toBeUndefined()
})

it('records no cost for a model with no rate, and warns once', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const usage = { input_tokens: 1, output_tokens: 1 }
  expect(claudeCost('claude-unpriced-test', usage)).toBeUndefined()
  expect(claudeCost('claude-unpriced-test', usage)).toBeUndefined()
  expect(warn).toHaveBeenCalledTimes(1)
  warn.mockRestore()
})
