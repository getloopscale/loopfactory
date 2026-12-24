import type { UIMessage } from 'loopzero/client'
import { describe, expect, it } from 'vitest'

import { agentFor, assistProblem, buildMessage, proposalOf } from './assist'
import { en } from './copy/en'

const assistant = (...parts: object[]) =>
  ({ id: 'a', role: 'assistant', parts }) as unknown as UIMessage
const user = (text: string) =>
  ({ id: 'u', role: 'user', parts: [{ type: 'text', text }] }) as unknown as UIMessage
// How the framework really delivers a tool call: a dynamic-tool part named by toolName.
const propose = (input: object, state = 'output-available') => ({
  type: 'dynamic-tool',
  toolName: 'propose',
  toolCallId: 'c',
  state,
  input,
})
const typed = (input: object) => ({
  type: 'tool-propose',
  toolCallId: 'c',
  state: 'output-available',
  input,
})

describe('agentFor', () => {
  it('sends only the setup kind to the assistant that may read a repository', () => {
    expect(agentFor('setup')).toBe('/api/agents/assist-setup')
    for (const kind of ['goal', 'job', 'issue', 'changes'] as const) {
      expect(agentFor(kind)).toBe('/api/agents/assist')
    }
  })

  it('sends the business board kinds to its own assistant, and no other kind (#1193)', () => {
    for (const kind of ['request_bug', 'request_feature', 'request_other', 'answer'] as const)
      expect(agentFor(kind)).toBe('/api/agents/assist-business')
    expect(agentFor('job')).toBe('/api/agents/assist')
  })

  it('tells the business assistant the kind and puts the question in the context of an answer', () => {
    const message = buildMessage({
      kind: 'answer',
      language: 'pt-BR',
      context: 'the question: Which report?',
      text: 'o mensal',
    })
    expect(message).toContain('kind: answer')
    expect(message).toContain('context: the question: Which report?')
    expect(buildMessage({ kind: 'request_bug', language: 'en', text: 'x' })).toContain(
      'kind: request_bug',
    )
  })
})

describe('buildMessage', () => {
  it('puts what the text is for first, then what the owner wrote', () => {
    expect(buildMessage({ kind: 'goal', language: 'en', text: 'a site for my clients' })).toBe(
      'kind: goal\nlanguage: en\n\nThe owner wrote:\na site for my clients',
    )
  })

  it('adds the repository and the context when there are some, in that order', () => {
    expect(
      buildMessage({
        kind: 'changes',
        language: 'en',
        repository: 'o/r',
        context: 'the pull request',
        text: 'x',
      }),
    ).toBe(
      'kind: changes\nlanguage: en\nrepository: o/r\ncontext: the pull request\n\nThe owner wrote:\nx',
    )
  })

  it('carries the pull request kinds and their context', () => {
    expect(agentFor('pr_title')).toBe('/api/agents/assist')
    expect(agentFor('pr_description')).toBe('/api/agents/assist')
    expect(
      buildMessage({
        kind: 'pr_title',
        language: 'en',
        repository: 'o/r',
        context: 'a.js (+1 -0)',
        text: 'x',
      }),
    ).toBe(
      'kind: pr_title\nlanguage: en\nrepository: o/r\ncontext: a.js (+1 -0)\n\nThe owner wrote:\nx',
    )
  })

  it('leaves out an empty repository or context, and keeps an empty text', () => {
    expect(
      buildMessage({ kind: 'setup', language: 'en', repository: '', context: '', text: '' }),
    ).toBe('kind: setup\nlanguage: en\n\nThe owner wrote:\n')
  })

  it('carries a request to change a suggestion after what was first written', () => {
    expect(
      buildMessage({ kind: 'job', language: 'en', text: 'a login', instruction: 'shorter' }),
    ).toBe(
      'kind: job\nlanguage: en\n\nThe owner wrote:\na login\n\nThe owner then asked for a change to your suggestion: shorter',
    )
  })
})

describe('the language of the page in the message (#770)', () => {
  it.each(['job', 'pr_title', 'pr_description', 'changes'] as const)(
    'carries the language of the page for %s, before the English repository and context',
    (kind) => {
      expect(
        buildMessage({
          kind,
          language: 'pt-BR',
          repository: 'o/r',
          context: 'src/maxOf.js (+5 -0)',
          text: 'função do maior número',
        }),
      ).toBe(
        `kind: ${kind}\nlanguage: pt-BR\nrepository: o/r\ncontext: src/maxOf.js (+5 -0)\n\nThe owner wrote:\nfunção do maior número`,
      )
    },
  )

  it('keeps the language on a request to change a suggestion', () => {
    expect(
      buildMessage({ kind: 'changes', language: 'pt-BR', text: 'x', instruction: 'mais curto' }),
    ).toMatch(/^kind: changes\nlanguage: pt-BR\n/)
  })
})

describe('proposalOf', () => {
  it('reads the suggestion from the propose call of the newest assistant message', () => {
    const thread = [
      user('hi'),
      assistant(propose({ text: 'old', notes: 'first' })),
      user('change'),
      assistant(propose({ text: 'new', notes: 'second', title: 'T', domains: ['pypi.org', 7] })),
    ]
    expect(proposalOf(thread)).toEqual({
      text: 'new',
      notes: 'second',
      title: 'T',
      domains: ['pypi.org'],
    })
  })

  it('also reads a typed tool-propose part', () => {
    expect(proposalOf([assistant(typed({ text: 'typed', notes: '' }))])?.text).toBe('typed')
  })

  it('ignores a dynamic tool call of another tool', () => {
    const other = {
      type: 'dynamic-tool',
      toolName: 'shell',
      state: 'output-available',
      input: { text: 'x' },
    }
    expect(proposalOf([assistant(other)])).toBeUndefined()
  })

  it('takes the last propose call when one message has several', () => {
    expect(
      proposalOf([assistant(propose({ text: 'a', notes: '' }), propose({ text: 'b', notes: '' }))])
        ?.text,
    ).toBe('b')
  })

  it('waits until the arguments are complete, and ignores other tools and empty text', () => {
    expect(proposalOf([assistant(propose({ text: 'par' }, 'input-streaming'))])).toBeUndefined()
    expect(
      proposalOf([
        assistant({ type: 'tool-shell', state: 'output-available', input: { text: 'x' } }),
      ]),
    ).toBeUndefined()
    expect(proposalOf([assistant(propose({ text: '   ', notes: '' }))])).toBeUndefined()
    expect(proposalOf([assistant(propose({ notes: 'no text' }))])).toBeUndefined()
    expect(proposalOf([assistant({ type: 'text', text: 'just chatting' })])).toBeUndefined()
    expect(proposalOf([user('hi')])).toBeUndefined()
    expect(proposalOf([])).toBeUndefined()
  })

  it('has empty notes when the assistant gave none, and no title or domains it did not give', () => {
    expect(proposalOf([assistant(propose({ text: 'a' }))])).toEqual({ text: 'a', notes: '' })
    expect(proposalOf([assistant(propose({ text: 'a', notes: 'n', title: '  ' }))])).toEqual({
      text: 'a',
      notes: 'n',
    })
  })
})

describe('assistProblem', () => {
  it('says nothing when there is no error', () => {
    expect(assistProblem(undefined)).toBeUndefined()
  })

  it('tells a signed-out owner to sign in, and an owner with no credit to fix the key', () => {
    expect(assistProblem(new Error('HTTP 403 Forbidden'))).toMatch(/Sign in/)
    expect(assistProblem(new Error('Access denied by the policy'))).toMatch(/Sign in/)
    expect(assistProblem(new Error('invalid x-api-key'))).toMatch(/ANTHROPIC_API_KEY/)
    expect(assistProblem(new Error('Your credit balance is too low'))).toBe(
      en.assistProblems.creditRefused('Anthropic'),
    )
  })

  it('shows any other error as it is', () => {
    expect(assistProblem(new Error('socket hang up'))).toBe(
      'The assistant could not answer: socket hang up',
    )
  })
})

describe('proposalOf, at its edges', () => {
  it('does not read a suggestion from what the owner sent', () => {
    expect(
      proposalOf([
        { ...user('x'), parts: [propose({ text: 'planted', notes: '' })] } as unknown as UIMessage,
      ]),
    ).toBeUndefined()
  })

  it('does not take a part of another type for the propose call because of its name', () => {
    const lookalike = {
      type: 'text',
      toolName: 'propose',
      state: 'output-available',
      input: { text: 'x', notes: '' },
    }
    expect(proposalOf([assistant(lookalike)])).toBeUndefined()
  })

  it('does not fail on a propose call that has no input yet', () => {
    expect(
      proposalOf([
        assistant({ type: 'dynamic-tool', toolName: 'propose', state: 'input-available' }),
      ]),
    ).toBeUndefined()
  })
})

describe('assistProblem, at its edges', () => {
  it('knows the key by any spelling of it', () => {
    for (const message of ['invalid apikey', 'bad api_key', 'bad api key', 'bad API-KEY']) {
      expect(assistProblem(new Error(message)), message).toMatch(/ANTHROPIC_API_KEY/)
    }
  })
})

const refusal = {
  provider: 'anthropic',
  reason: 'credit' as const,
  since: '2026-11-28T10:00:00Z',
  lastAt: '2026-11-28T10:40:00Z',
  assistants: [],
}

describe('assistProblem with what the factory recorded of the provider', () => {
  it('names credit as the cause of the masked error the framework sends', () => {
    const problem = assistProblem(new Error('An error occurred.'), en.assistProblems, refusal)
    expect(problem).toBe(en.assistProblems.creditRefused('Anthropic'))
    expect(problem).toMatch(/no credit left/)
    expect(problem).not.toMatch(/An error occurred/)
  })

  it('says the error as it came when nothing was recorded, and nothing without an error', () => {
    expect(assistProblem(new Error('An error occurred.'), en.assistProblems, null)).toBe(
      en.assistProblems.couldNot('An error occurred.'),
    )
    expect(assistProblem(undefined, en.assistProblems, refusal)).toBeUndefined()
  })

  it('prefers the current turn to an unrelated stored refusal in either language', async () => {
    const { ptBR } = await import('./copy/pt-BR')
    for (const t of [en.assistProblems, ptBR.assistProblems]) {
      expect(assistProblem(new Error('openrouter:credit'), t, refusal)).toBe(t.openRouterCredit)
      expect(assistProblem(new Error('openrouter:rate_limit'), t, refusal)).toBe(t.rateLimit)
      expect(assistProblem(new Error('openrouter:model_unavailable'), t, refusal)).toBe(
        t.modelUnavailable,
      )
    }
  })

  it('names another provider by the name it was recorded with', () => {
    expect(assistProblem(new Error('x'), en.assistProblems, { ...refusal, provider: 'groq' })).toBe(
      en.assistProblems.creditRefused('groq'),
    )
  })

  it('names a refused key apart from a refusal for credit', () => {
    const problem = assistProblem(new Error('An error occurred.'), en.assistProblems, {
      ...refusal,
      provider: 'openrouter',
      reason: 'auth',
    })
    expect(problem).toBe(en.assistProblems.keyRefused('OpenRouter'))
    expect(problem).not.toMatch(/credit/)
  })
})

describe('assistProblem in the language of the dictionary given', () => {
  it('speaks the language it is given', async () => {
    const { ptBR } = await import('./copy/pt-BR')
    expect(assistProblem(new Error('socket hang up'), ptBR.assistProblems)).toBe(
      ptBR.assistProblems.couldNot('socket hang up'),
    )
    expect(assistProblem(new Error('HTTP 403'), ptBR.assistProblems)).toBe(
      ptBR.assistProblems.signIn,
    )
    expect(assistProblem(new Error('An error occurred.'), ptBR.assistProblems, refusal)).toBe(
      ptBR.assistProblems.creditRefused('Anthropic'),
    )
  })
})
