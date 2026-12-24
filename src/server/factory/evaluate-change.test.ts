import { expect, it } from 'vitest'
import { evaluationMode } from './evaluate-change'

it('requires explicit auto and defaults unknown or missing settings to trial', () => {
  expect(evaluationMode({})).toBe('trial')
  expect(evaluationMode({ FACTORY_EVALUATION_MODE: 'AUTO' })).toBe('trial')
  for (const mode of ['trial', 'off', 'auto'])
    expect(evaluationMode({ FACTORY_EVALUATION_MODE: mode })).toBe(mode)
})
