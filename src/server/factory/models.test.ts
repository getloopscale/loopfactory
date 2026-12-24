import { describe, expect, it } from 'vitest'

import { assistModel, chatModel, coordinatorModel, DEFAULT_OPENROUTER_MODEL } from './models'

describe('the model the coordinator drafts with', () => {
  it('is the factory default through OpenRouter when nothing names another', () => {
    expect(coordinatorModel({})).toBe(DEFAULT_OPENROUTER_MODEL)
  })

  it('is the one FACTORY_COORDINATOR_MODEL names, and an empty value is no name', () => {
    expect(coordinatorModel({ FACTORY_COORDINATOR_MODEL: 'openrouter/x/y' })).toBe('openrouter/x/y')
    expect(coordinatorModel({ FACTORY_COORDINATOR_MODEL: '' })).toBe(DEFAULT_OPENROUTER_MODEL)
  })

  it('does not follow the assistants of the panel', () => {
    expect(coordinatorModel({ FACTORY_ASSIST_MODEL: 'anthropic/claude-sonnet-4-6' })).toBe(
      DEFAULT_OPENROUTER_MODEL,
    )
  })
})

describe('the default model of the assistants on OpenRouter', () => {
  it('is Claude Haiku 5.5, the cheapest model that passed the panel tasks', () => {
    expect(DEFAULT_OPENROUTER_MODEL).toBe('openrouter/anthropic/claude-haiku-5.5')
  })

  it('is what the chat and the assistants of the panel use when nothing names another', () => {
    expect(chatModel({})).toBe(DEFAULT_OPENROUTER_MODEL)
    expect(assistModel({})).toBe(DEFAULT_OPENROUTER_MODEL)
  })
})
