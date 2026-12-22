// @vitest-environment jsdom
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BusinessBoardView, BusinessCard } from '../../shared/business-board'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'
import Page from './page'

const agents = vi.hoisted(() => [] as string[])
vi.mock('loopzero/client', () => ({
  useAgent: (path: string) => {
    agents.push(path)
    return { thread: [], status: 'idle', error: undefined, send: vi.fn(), reset: vi.fn() }
  },
}))

const render = (ui: ReactElement, language = 'en') => {
  window.localStorage.setItem(LANGUAGE_KEY, language)
  return rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })
}

const HOUR = 3_600_000
const card = (over: Partial<BusinessCard>): BusinessCard => ({
  taskId: 1,
  repository: 'paulo/app',
  issueNumber: 7,
  url: 'https://github.com/paulo/app/issues/7',
  title: 'The export button does nothing',
  column: 'being_built',
  since: new Date(Date.now() - 5 * HOUR).toISOString(),
  stalled: false,
  queuePosition: null,
  question: null,
  version: null,
  releaseCheck: null,
  mayTakeMoreRounds: false,
  priority: null,
  mine: true,
  ...over,
})

type Call = { url: string; method: string; body: unknown }
function serve(board: Partial<BusinessBoardView>, answers: Record<string, unknown> = {}) {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const key = `${method} ${url}`
      if (key in answers) return Response.json(answers[key])
      return Response.json({ role: 'requester', cards: [], repositories: ['paulo/app'], ...board })
    }),
  )
  return calls
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  agents.length = 0
})

describe('the business board', () => {
  it('puts each request in its column, with its time there, and never a technical reason', async () => {
    serve({
      cards: [
        card({ title: 'Queued one', column: 'queued', queuePosition: 3 }),
        card({
          title: 'Handed over',
          issueNumber: 8,
          column: 'with_engineering',
          stalled: true,
          since: new Date(Date.now() - 50 * HOUR).toISOString(),
        }),
        card({ title: 'Slow page', issueNumber: 9, mayTakeMoreRounds: true }),
      ],
    })
    render(<Page />)
    expect(await screen.findByText('Queued one')).toBeDefined()
    expect(screen.getByText(/Number 3 in the queue/)).toBeDefined()
    expect(screen.getByText(en.requests.withEngineering)).toBeDefined()
    expect(screen.getByText(en.requests.stalled)).toBeDefined()
    expect(screen.getByText(en.requests.inColumn(2, 2))).toBeDefined()
    expect(screen.getByText(en.requests.mayTakeMoreRounds)).toBeDefined()
    for (const column of Object.values(en.requests.columns))
      expect(screen.getByRole('region', { name: column })).toBeDefined()
  })

  it('names the version of a live request and lets a PM open the journeys of its passed round', async () => {
    const calls = serve(
      {
        role: 'pm',
        cards: [
          card({
            column: 'live',
            version: 'v1.2.0',
            releaseCheck: { roundId: 4, passedAt: new Date().toISOString() },
          }),
        ],
      },
      {
        'GET /api/requests/rounds/4': {
          id: 4,
          tag: 'v1.2.0',
          repository: 'paulo/app',
          passedAt: null,
          journeys: [
            { title: 'Sign in', state: 'passed', steps: ['Open'], oracle: 'o', observed: 'seen' },
          ],
        },
      },
    )
    render(<Page />)
    expect(await screen.findByText(en.requests.version('v1.2.0'))).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.requests.openJourneys }))
    expect(await screen.findByText('Sign in')).toBeDefined()
    expect(calls.some((c) => c.url === '/api/requests/rounds/4')).toBe(true)
    expect(calls.some((c) => c.url.includes('/shots/'))).toBe(false)
  })

  it('gives a requester no priority and no journeys, and a PM the priority', async () => {
    serve({
      cards: [
        card({
          column: 'live',
          version: 'v1',
          releaseCheck: { roundId: 4, passedAt: new Date().toISOString() },
        }),
      ],
    })
    render(<Page />)
    await screen.findByText(en.requests.version('v1'))
    expect(screen.queryByRole('button', { name: en.requests.openJourneys })).toBeNull()
    expect(screen.queryByLabelText(en.requests.priority)).toBeNull()
    cleanup()

    const calls = serve({ role: 'pm', cards: [card({ priority: 3 })] })
    render(<Page />)
    fireEvent.change(await screen.findByLabelText(en.requests.priority), {
      target: { value: '1' },
    })
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST')).toMatchObject({
        url: '/api/requests/1/priority',
        body: { priority: 1 },
      }),
    )
  })

  it('sends the answer to a question from the board', async () => {
    const calls = serve(
      {
        cards: [
          card({
            column: 'needs_answer',
            question: { id: 5, text: 'Which report?', answered: false },
          }),
        ],
      },
      { 'POST /api/requests/1/answer': { ok: true } },
    )
    render(<Page />)
    expect(await screen.findByText('Which report?')).toBeDefined()
    fireEvent.change(screen.getByLabelText(en.requests.answerLabel), {
      target: { value: 'The monthly one' },
    })
    fireEvent.click(screen.getByRole('button', { name: en.requests.send }))
    expect(await screen.findByText(en.requests.answered)).toBeDefined()
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      questionId: 5,
      text: 'The monthly one',
    })
    expect(agents.every((path) => path === '/api/agents/assist-business')).toBe(true)
  })

  it('creates a request, with a description that asks for acceptance criteria for a feature', async () => {
    const calls = serve({}, { 'POST /api/requests': { number: 100, url: 'u' } })
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.newRequest }))
    expect(screen.getByText(en.requests.form.hintBug)).toBeDefined()
    fireEvent.change(screen.getByLabelText(en.requests.form.kind), {
      target: { value: 'feature' },
    })
    expect(screen.getByText(en.requests.form.hintFeature)).toBeDefined()
    fireEvent.change(screen.getByRole('textbox', { name: en.requests.form.titleField }), {
      target: { value: 'Export to CSV' },
    })
    fireEvent.change(screen.getByLabelText(en.requests.form.description), {
      target: { value: 'Done when: a CSV downloads.' },
    })
    fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
    expect(await screen.findByText(en.requests.form.created(100))).toBeDefined()
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      repository: 'paulo/app',
      kind: 'feature',
      title: 'Export to CSV',
      description: 'Done when: a CSV downloads.',
    })
    expect(agents.length).toBeGreaterThan(0)
    expect(agents.every((path) => path === '/api/agents/assist-business')).toBe(true)
  })

  it('speaks Brazilian Portuguese', async () => {
    serve({ cards: [card({ column: 'needs_answer', stalled: true })] })
    render(<Page />, 'pt-BR')
    expect(
      await screen.findByRole('region', { name: ptBR.requests.columns.needs_answer }),
    ).toBeDefined()
    expect(screen.getByText(ptBR.requests.stalled)).toBeDefined()
    expect(screen.getByRole('button', { name: ptBR.requests.newRequest })).toBeDefined()
  })
})
