import { streamAgentTurnInProcess } from 'loopzero-agents'
import { consumeUIMessageStream } from 'loopzero-agents/client'
import { afterEach, expect, it, vi } from 'vitest'

import { buildAssistant } from './assistant'

vi.mock('../db', () => ({
  getDb: () => {
    throw new Error('No database in this test')
  },
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([
  [402, "This request's maximum cost exceeds your available credits.", 'openrouter:credit'],
  [429, 'Too many requests', 'openrouter:rate_limit'],
  [404, 'No endpoints found for this model', 'openrouter:model_unavailable'],
  [404, 'Other missing resource', 'An error occurred.'],
] as const)(
  'safely presents OpenRouter HTTP %i (%s) in the UI stream',
  async (status, message, expected) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const request = vi.fn(async () =>
      Response.json(
        { error: { code: status, message: message + ' PRIVATE_SENTINEL' } },
        { status },
      ),
    )
    vi.stubGlobal('fetch', request)
    const agent = buildAssistant('openrouter/openai/gpt-4.1-mini', {
      system: 'Answer briefly.',
      tools: {},
      asks: {},
      knowledge: false,
    })
    const chunks = []
    for await (const chunk of streamAgentTurnInProcess(
      { default: agent },
      'sk-or-v1-' + 'a'.repeat(64),
      { message: 'Hello' },
    )) {
      chunks.push(chunk)
    }
    const sse = chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join('')
    await expect(consumeUIMessageStream(new Response(sse), () => {})).rejects.toMatchObject({
      message: expected,
    })
    expect(request).toHaveBeenCalled()
    expect(chunks).toContainEqual({ type: 'error', errorText: expected })
    expect(JSON.stringify(chunks)).not.toContain('PRIVATE_SENTINEL')
  },
)
