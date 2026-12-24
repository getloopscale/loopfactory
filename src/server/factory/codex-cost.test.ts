import { expect, it } from 'vitest'
import { codexCost } from './codex-cost'

it('prices cache hits only once and applies the selected model rates', () => {
  const usage = { input_tokens: 1_000_000, cached_input_tokens: 400_000, output_tokens: 100_000 }
  expect(codexCost('gpt-6.1-terra', usage)).toBeCloseTo(1.12, 8)
  expect(codexCost('gpt-6.2-sol', usage)).toBeCloseTo(2.24, 8)
  expect(codexCost('gpt-5.3-codex', usage)).toBeCloseTo(2.52, 8)
})

it('distinguishes measured zero use from missing or impossible counts', () => {
  const model = 'gpt-6.1-terra'
  expect(codexCost(model, { input_tokens: 0, output_tokens: 0 })).toBe(0)
  expect(codexCost(model, { input_tokens: 1 })).toBeUndefined()
  expect(
    codexCost(model, { input_tokens: 1, cached_input_tokens: 2, output_tokens: 0 }),
  ).toBeUndefined()
  expect(codexCost(model, { input_tokens: -1, output_tokens: 1 })).toBeUndefined()
})
