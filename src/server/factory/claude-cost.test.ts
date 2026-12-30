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
  expect(claudeCost('claude-sonnet-5-5', usage)).toBeCloseTo(0.2 + 0.5 + 0.1 + 0.5, 8)
  expect(claudeCost('claude-opus-5-5', usage)).toBeCloseTo(0.4 + 1 + 0.2 + 1, 8)
  expect(claudeCost('claude-fable-5-1', usage)).toBeCloseTo(1 + 2.5 + 0.25 + 2.5, 8)
})

it('prices the cache reads of Sonnet 5.5 at a twentieth of its input rate', () => {
  const usage = { input_tokens: 0, cache_read_input_tokens: 1_000_000, output_tokens: 0 }
  expect(claudeCost('claude-sonnet-5-5', usage)).toBeCloseTo(0.1, 8)
})

it('prices the current models', () => {
  const usage = {
    input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  }
  expect(claudeCost('claude-fable-5-2', usage)).toBeCloseTo(8 + 10 + 0.2 + 40, 8)
  expect(claudeCost('claude-opus-5-6', usage)).toBeCloseTo(4 + 5 + 0.2 + 20, 8)
  expect(claudeCost('claude-sonnet-5-6', usage)).toBeCloseTo(2 + 2.5 + 0.1 + 10, 8)
})

it('prices a Haiku 5.5 message over 100,000 prompt tokens at its higher tier', () => {
  const at = (input: number) => ({
    input_tokens: input,
    cache_creation_input_tokens: 40_000,
    cache_read_input_tokens: 50_000,
    output_tokens: 10_000,
  })
  // 100,000 prompt tokens: the lower tier.
  expect(claudeCost('claude-haiku-5-5', at(10_000))).toBeCloseTo(
    (10_000 * 0.1 + 40_000 * 0.125 + 50_000 * 0.01 + 10_000 * 0.5) / 1e6,
    10,
  )
  // 100,001: input, writes, reads and output all at the higher tier.
  expect(claudeCost('claude-haiku-5-5', at(10_001))).toBeCloseTo(
    (10_001 * 0.5 + 40_000 * 0.625 + 50_000 * 0.05 + 10_000 * 2.5) / 1e6,
    10,
  )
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
