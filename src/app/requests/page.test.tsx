// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BusinessBoardView, BusinessCard, BusinessMetrics } from '../../shared/business-board'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'
import Page from './page'

const agents = vi.hoisted(() => [] as string[])
const sent = vi.hoisted(() => [] as string[])
vi.mock('loopzero/client', () => ({
  useAgent: (path: string) => {
    agents.push(path)
    return {
      thread: [],
      status: 'idle',
      error: undefined,
      send: (input: { message: string }) => sent.push(input.message),
      reset: () => {},
    }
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
  opening: null,
  claim: null,
  unpostedAnswer: null,
  url: 'https://github.com/paulo/app/issues/7',
  title: 'The export button does nothing',
  column: 'being_built',
  since: new Date(Date.now() - 5 * HOUR).toISOString(),
  stalled: false,
  queuePosition: null,
  question: null,
  versions: [],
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
      if (key in answers) {
        const answer = answers[key]
        // A refusal is given as `{ status, message }` with a status of 400 or more.
        const status = (answer as { status?: number } | undefined)?.status
        if (status !== undefined && status >= 400) return Response.json(answer, { status })
        return Response.json(answer)
      }
      return Response.json({
        role: 'requester',
        cards: [],
        repositories: ['paulo/app'],
        olderLive: 0,
        ...board,
      })
    }),
  )
  return calls
}

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.unstubAllGlobals()
  agents.length = 0
  sent.length = 0
})

const HOURS = (n: number) => n * HOUR
const metrics = (over: Partial<BusinessMetrics> = {}): BusinessMetrics => ({
  periodDays: 30,
  live: 4,
  reviews: { accepted: 1, changes: 2, unreviewed: 1 },
  open: 2,
  requestToLive: { medianMs: HOURS(26), p90Ms: HOURS(50) },
  waitingOnBusiness: { medianMs: HOURS(3), share: 0.25 },
  liveWithoutPerson: 0.75,
  sentBack: 0.5,
  ...over,
})

/** The measures strip, opened: closed, it shows only the lead figures, as the engineering page's does. */
async function openMeasures(copy: typeof en = en): Promise<HTMLElement> {
  const strip = await screen.findByRole('group', { name: copy.requests.metrics.title })
  // The strip remembers it was opened, so a second render in the same test starts open.
  const show = within(strip).queryByRole('button', { name: copy.pulse.show })
  if (show) fireEvent.click(show)
  expect(within(strip).getByRole('button', { name: copy.pulse.hide })).toBeDefined()
  return screen.getByRole('group', { name: copy.requests.metrics.title })
}

describe('the measures of the board', () => {
  it('shows each measure, and cost only when the server gives it', async () => {
    serve({ role: 'pm', metrics: metrics({ costPerRequest: { meanUsd: 4.5, incomplete: true } }) })
    render(<Page />)
    const strip = await openMeasures()
    const text = strip.textContent ?? ''
    expect(text).toContain('1d 2h')
    expect(text).toContain(en.requests.metrics.p90('2d 2h'))
    expect(text).toContain(en.requests.metrics.counts(4, 2))
    expect(text).toContain('3h')
    expect(text).toContain(en.requests.metrics.ofTheTime('25%'))
    expect(text).toContain('75%')
    expect(text).toContain('50%')
    expect(text).toContain('$4.50')
    expect(text).toContain(en.requests.metrics.incomplete)
    cleanup()

    serve({ role: 'requester', metrics: metrics() })
    render(<Page />)
    await openMeasures()
    expect(screen.queryByText(en.requests.metrics.cost)).toBeNull()
  })

  it('shows every figure of the requests card outside the capped top part, so none is cut off (#1585)', async () => {
    for (const [language, copy] of [
      ['en', en],
      ['pt-BR', ptBR],
    ] as const) {
      serve({
        role: 'pm',
        cards: [card({ title: 'Building' })],
        metrics: metrics({ costPerRequest: { meanUsd: 0.08, incomplete: false } }),
      })
      render(<Page />, language)
      const m = copy.requests.metrics
      const region = await openMeasures(copy)
      expect(region.closest('[data-top]')).toBeNull()
      const layout = region.closest('[data-layout="board"]')!
      expect(layout).not.toBeNull()
      for (let el = region.parentElement; el && el !== layout; el = el.parentElement) {
        const classes = el.className.split(' ')
        expect(classes.some((c) => c.startsWith('max-h-'))).toBe(false)
        expect(classes).not.toContain('overflow-y-auto')
        expect(classes).not.toContain('overflow-auto')
      }
      const wrapper = region.closest('[data-measures]')!
      expect(wrapper.className.split(' ')).toContain('shrink-0')
      expect(wrapper.parentElement).toBe(layout)
      expect(screen.getByTestId('request-columns').parentElement).toBe(layout)
      const figures = within(region)
      for (const label of [
        m.requestToLive,
        m.waiting,
        m.withoutPerson,
        m.sentBack,
        m.accepted,
        m.changes,
        m.unreviewed,
        m.cost,
      ]) {
        expect(figures.getByText(label)).toBeDefined()
      }
      expect(region.textContent).toContain('$0.08')
      cleanup()
    }
  })

  it('says there is no data instead of zero', async () => {
    serve({
      role: 'pm',
      metrics: metrics({
        live: 0,
        requestToLive: null,
        waitingOnBusiness: null,
        liveWithoutPerson: null,
        sentBack: null,
        costPerRequest: null,
      }),
    })
    render(<Page />)
    await openMeasures()
    expect(screen.getAllByText(en.requests.metrics.noData)).toHaveLength(5)
    expect(screen.queryByText('0%')).toBeNull()
  })

  it('reads the board again for the period the viewer picks', async () => {
    const calls = serve({ metrics: metrics() })
    render(<Page />)
    const select = (await screen.findByLabelText(en.requests.metrics.period)) as HTMLSelectElement
    fireEvent.change(select, { target: { value: '365' } })
    // Until the period's board answers, the strip does not show the last period's numbers as this one's.
    expect(screen.getByRole('status').textContent).toBe(en.layout.loading)
    await waitFor(() => expect(calls.some((c) => c.url === '/api/requests?period=365')).toBe(true))
    // The default period is the board's own path.
    expect(calls[0].url).toBe('/api/requests')
  })

  it('keeps a typed request, its submission and a typed answer when the period changes', async () => {
    const calls = serve(
      {
        metrics: metrics(),
        cards: [card({ column: 'needs_answer', question: { id: 5, text: 'Which report?' } })],
      },
      { 'POST /api/requests': { status: 502, message: 'GitHub answered 502' } },
    )
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.newRequest }))
    fireEvent.change(screen.getByRole('textbox', { name: en.requests.form.titleField }), {
      target: { value: 'Export to CSV' },
    })
    fireEvent.change(screen.getByLabelText(en.requests.form.description), {
      target: { value: 'A CSV downloads.' },
    })
    fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
    await screen.findByText(/GitHub answered 502/)
    fireEvent.change(screen.getByLabelText(en.requests.answerLabel), {
      target: { value: 'The monthly one' },
    })

    fireEvent.change(screen.getByLabelText(en.requests.metrics.period), {
      target: { value: '90' },
    })
    await waitFor(() => expect(calls.some((c) => c.url === '/api/requests?period=90')).toBe(true))
    await waitFor(() =>
      expect(
        calls.filter((c) => c.url === '/api/requests?period=90' && c.method === 'GET'),
      ).toHaveLength(1),
    )

    expect(
      (screen.getByRole('textbox', { name: en.requests.form.titleField }) as HTMLInputElement)
        .value,
    ).toBe('Export to CSV')
    expect((screen.getByLabelText(en.requests.answerLabel) as HTMLTextAreaElement).value).toBe(
      'The monthly one',
    )
    // Sent again, the same submission: no second issue for one request.
    fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2))
    const [first, second] = calls.filter((c) => c.method === 'POST')
    expect((second.body as { submissionId: string }).submissionId).toBe(
      (first.body as { submissionId: string }).submissionId,
    )
  })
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
    expect(screen.getByTitle(en.requests.inColumn(2, 2)).textContent).toBe(
      en.requests.inColumnShort(2, 2),
    )
    expect(screen.getByText(en.requests.mayTakeMoreRounds)).toBeDefined()
    for (const column of Object.values(en.requests.columns))
      expect(screen.getByRole('region', { name: column })).toBeDefined()
  })

  it('keeps cancelled requests visible and separate from engineering handoffs', async () => {
    const cancelled = card({ column: 'cancelled', mayTakeMoreRounds: true })
    serve({
      cards: [
        cancelled,
        card({ title: 'Handed over', issueNumber: 8, column: 'with_engineering' }),
      ],
    })
    render(<Page />)
    const stopped = within(await screen.findByRole('region', { name: 'Cancelled' }))
    expect(stopped.getByText(cancelled.title)).toBeDefined()
    expect(stopped.getByTitle('paulo/app#7').getAttribute('href')).toBe(
      'https://github.com/paulo/app/issues/7',
    )
    expect(stopped.queryByText(en.requests.withEngineering)).toBeNull()
    expect(stopped.queryByText(en.requests.stalled)).toBeNull()
    expect(stopped.queryByText(en.requests.mayTakeMoreRounds)).toBeNull()
    const engineering = within(
      screen.getByRole('region', { name: en.requests.columns.with_engineering }),
    )
    expect(engineering.queryByText(cancelled.title)).toBeNull()
    expect(engineering.getByText(en.requests.withEngineering)).toBeDefined()
  })

  it('puts the columns side by side, each scrolling by itself, in a board that keeps the height of the window (#1237)', async () => {
    serve({ cards: [card({ title: 'Building' }), card({ issueNumber: 8, column: 'to_accept' })] })
    render(<Page />)
    expect(await screen.findByText('Building')).toBeDefined()
    const regions = Object.values(en.requests.columns).map((name) =>
      screen.getByRole('region', { name }),
    )
    expect(regions).toHaveLength(8)
    const row = regions[0].parentElement!
    expect(screen.getByTestId('request-columns').contains(row)).toBe(true)
    for (const region of regions) expect(region.parentElement).toBe(row)
    expect(row.style.gridTemplateColumns).toContain('repeat(8,')
    expect(row.parentElement!.className).toContain('overflow-x-auto')
    // A column with cards scrolls them by itself; an empty one only says it is empty.
    for (const name of [en.requests.columns.being_built, en.requests.columns.to_accept]) {
      const list = screen.getByRole('region', { name }).querySelector('ul')!
      expect(list.className).toContain('overflow-y-auto')
    }
    // It takes the height its frame gives and nothing more, so a short window never makes the page scroll.
    const page = row.closest('[data-layout="board"]')!
    expect(page.className.split(' ')).toEqual(
      expect.arrayContaining(['h-full', 'min-h-0', 'flex-col']),
    )
    expect(page.className).not.toMatch(/\bmin-h-(?!0\b)|100vh/)
  })

  it('offers the older accepted requests when no recent one is in Accepted', async () => {
    serve({ cards: [card({ title: 'Building' })], olderLive: 3 })
    render(<Page />)
    expect(await screen.findByText('Building')).toBeDefined()
    const accepted = within(screen.getByRole('region', { name: en.requests.columns.accepted }))
    expect(accepted.getByText(en.requests.empty)).toBeDefined()
    expect(accepted.getByRole('button', { name: en.requests.olderLive(3) })).toBeDefined()
  })

  it('shows the older accepted requests when asked, and only the recent ones again', async () => {
    const recentCard = card({
      title: 'Shipped yesterday',
      column: 'accepted',
      versions: ['v2.0.0'],
    })
    const olderCard = card({
      title: 'Shipped last month',
      issueNumber: 3,
      column: 'accepted',
      versions: ['v1.0.0'],
    })
    const calls = serve(
      { cards: [recentCard], olderLive: 1 },
      {
        'GET /api/requests?older=1': {
          role: 'requester',
          cards: [recentCard, olderCard],
          repositories: ['paulo/app'],
          olderLive: 1,
        },
      },
    )
    render(<Page />)
    expect(await screen.findByText('Shipped yesterday')).toBeDefined()
    expect(screen.queryByText('Shipped last month')).toBeNull()
    expect(calls.map((c) => c.url)).toEqual(['/api/requests'])

    fireEvent.click(screen.getByRole('button', { name: en.requests.olderLive(1) }))
    expect(await screen.findByText('Shipped last month')).toBeDefined()
    expect(screen.getByText('Shipped yesterday')).toBeDefined()
    expect(calls.at(-1)!.url).toBe('/api/requests?older=1')

    fireEvent.click(screen.getByRole('button', { name: en.requests.recentLive }))
    await waitFor(() => expect(screen.queryByText('Shipped last month')).toBeNull())
    expect(screen.getByText('Shipped yesterday')).toBeDefined()
    expect(screen.getByRole('button', { name: en.requests.olderLive(1) })).toBeDefined()
    expect(calls.at(-1)!.url).toBe('/api/requests')
  })

  it('keeps room for the columns however tall the form is: the title, the notices and the form share a capped part that scrolls (#1237)', async () => {
    serve({ cards: [card({ title: 'Building' })] })
    render(<Page />)
    expect(await screen.findByText('Building')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.requests.newRequest }))
    const form = await screen.findByRole('region', { name: en.requests.form.title })
    const top = screen.getByRole('heading', { name: en.requests.title }).closest('[data-top]')!
    expect(top).not.toBeNull()
    expect(top.contains(form)).toBe(true)
    const fields = within(form)
    expect(fields.getByText(en.requests.form.scrollHint)).toBeDefined()
    expect(fields.getByRole('textbox', { name: en.requests.form.titleField })).toBeDefined()
    expect(fields.getByLabelText(en.requests.form.description)).toBeDefined()
    expect(fields.getByRole('button', { name: en.requests.form.create })).toBeDefined()
    expect(top.className.split(' ')).toEqual(
      expect.arrayContaining(['max-h-[40%]', 'shrink-0', 'overflow-y-auto']),
    )
    const columns = screen.getByTestId('request-columns')
    expect(columns.className.split(' ')).toEqual(expect.arrayContaining(['min-h-0', 'flex-1']))
    expect(columns.parentElement).toBe(top.parentElement)
  })

  it('shows where to scroll for the remaining request fields and submit button (#1449)', async () => {
    serve({})
    render(<Page />)
    const toggle = await screen.findByRole('button', { name: en.requests.newRequest })
    const f = en.requests.form
    expect(screen.queryByText(f.scrollHint)).toBeNull()
    fireEvent.click(toggle)
    const hint = screen.getByText(f.scrollHint)
    const product = screen.getByLabelText(f.repository)
    expect(hint.compareDocumentPosition(product) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(toggle)
    expect(screen.queryByText(f.scrollHint)).toBeNull()
  })

  it('omits the scroll hint when no product accepts requests', async () => {
    serve({ repositories: [] })
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.newRequest }))
    expect(screen.getByText(en.requests.form.noRepositories)).toBeDefined()
    expect(screen.queryByText(en.requests.form.scrollHint)).toBeNull()
  })

  it('offers no older live requests when there are none', async () => {
    serve({ cards: [card({ column: 'to_accept', versions: ['v1.0.0'] })], olderLive: 0 })
    render(<Page />)
    expect(await screen.findByText(en.requests.publishedIn('v1.0.0'))).toBeDefined()
    expect(screen.queryByRole('button', { name: en.requests.olderLive(0) })).toBeNull()
  })

  it('names the version of a live request and lets a PM open the journeys of its passed round', async () => {
    const calls = serve(
      {
        role: 'pm',
        cards: [
          card({
            column: 'to_accept',
            versions: ['v1.2.0'],
            releaseCheck: { roundId: 4, tag: 'v1.2.0', passedAt: new Date().toISOString() },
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
    expect(await screen.findByText(en.requests.publishedIn('v1.2.0'))).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.requests.openJourneys }))
    expect(await screen.findByText('Sign in')).toBeDefined()
    expect(calls.some((c) => c.url === '/api/requests/rounds/4')).toBe(true)
    expect(calls.some((c) => c.url.includes('/shots/'))).toBe(false)
  })

  it('gives a requester no priority and no journeys, and a PM the priority', async () => {
    serve({
      cards: [
        card({
          column: 'to_accept',
          versions: ['v1'],
          releaseCheck: { roundId: 4, tag: 'v1', passedAt: new Date().toISOString() },
        }),
      ],
    })
    render(<Page />)
    await screen.findByText(en.requests.publishedIn('v1'))
    expect(screen.queryByRole('button', { name: en.requests.openJourneys })).toBeNull()
    expect(screen.queryByLabelText(en.requests.priority)).toBeNull()
    cleanup()

    const calls = serve(
      { role: 'pm', cards: [card({ priority: 3 })] },
      { 'POST /api/requests/1/priority': { taskId: 1, priority: 1 } },
    )
    render(<Page />)
    const select = (await screen.findByLabelText(en.requests.priority)) as HTMLSelectElement
    fireEvent.change(select, { target: { value: '1' } })
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST')).toMatchObject({
        url: '/api/requests/1/priority',
        body: { priority: 1 },
      }),
    )
    await waitFor(() => expect(select.disabled).toBe(false))
    expect(select.value).toBe('1')
  })

  it('shows a viewer every card, its column, versions and question, and no control that writes (#1238)', async () => {
    const calls = serve({
      role: 'viewer',
      cards: [
        card({
          title: 'From Alice',
          column: 'needs_answer',
          question: { id: 5, text: 'Which report?' },
          priority: 2,
          unpostedAnswer: { taskId: 1, questionId: 5 },
        }),
        card({
          taskId: 2,
          issueNumber: 8,
          title: 'From Bob',
          column: 'to_accept',
          mine: false,
          versions: ['v2.0.0'],
          releaseCheck: { roundId: 4, tag: 'v2.0.0', passedAt: new Date().toISOString() },
        }),
        card({
          taskId: null,
          issueNumber: null,
          title: 'Unconfirmed',
          column: 'queued',
          claim: '00000000-0000-4000-8000-000000000001',
          opening: 'unconfirmed',
        }),
      ],
    })
    render(<Page />)
    expect(await screen.findByText('From Alice')).toBeDefined()
    expect(screen.getByText('From Bob')).toBeDefined()
    expect(screen.getByText('Which report?')).toBeDefined()
    expect(screen.getByText(en.requests.publishedIn('v2.0.0'))).toBeDefined()
    expect(screen.getByRole('region', { name: en.requests.columns.needs_answer })).toBeDefined()
    expect(screen.queryByRole('button', { name: en.requests.newRequest })).toBeNull()
    expect(screen.queryByLabelText(en.requests.answerLabel)).toBeNull()
    expect(screen.queryByRole('button', { name: en.requests.postAgain })).toBeNull()
    expect(screen.queryByRole('button', { name: en.requests.checkAgain })).toBeNull()
    expect(screen.queryByLabelText(en.requests.priority)).toBeNull()
    expect(screen.queryByRole('button', { name: en.requests.openJourneys })).toBeNull()
    expect(calls.every((c) => c.method === 'GET' && c.url === '/api/requests')).toBe(true)
  })

  it('shows the confirmed priority again when the change is refused, and reads the board again', async () => {
    const calls = serve(
      { role: 'pm', cards: [card({ priority: 3 })] },
      { 'POST /api/requests/1/priority': { status: 409, message: 'GitHub refused the label' } },
    )
    render(<Page />)
    const select = (await screen.findByLabelText(en.requests.priority)) as HTMLSelectElement
    fireEvent.change(select, { target: { value: '1' } })
    expect(await screen.findByText('GitHub refused the label')).toBeDefined()
    expect(select.value).toBe('3')
    // A change that failed halfway may have moved the labels: what they give now comes with the next read.
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'GET' && c.url === '/api/requests').length,
      ).toBeGreaterThan(1),
    )
  })

  it('shows when the factory may answer while keeping the answer field available', async () => {
    const automaticAnswerAt = '2026-12-25T19:44:28Z'
    serve({
      cards: [
        card({
          column: 'needs_answer',
          question: { id: 5, text: 'Which report?', automaticAnswerAt },
        }),
      ],
    })
    render(<Page />)
    expect(
      await screen.findByText(
        en.requests.automaticAnswer(new Date(automaticAnswerAt).toLocaleString()),
      ),
    ).toBeDefined()
    expect(screen.getByLabelText(en.requests.answerLabel)).toBeDefined()
  })

  it('sends the answer to a question from the board', async () => {
    const calls = serve(
      {
        cards: [
          card({
            column: 'needs_answer',
            question: { id: 5, text: 'Which report?' },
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
    // The assistant is asked for an answer, with the question as its context, never for a job.
    fireEvent.click(screen.getByRole('button', { name: en.assist.label.answer }))
    expect(sent.at(-1)).toContain('kind: answer')
    expect(sent.at(-1)).toContain('context: the question: Which report?')
    fireEvent.click(screen.getByRole('button', { name: en.requests.send }))
    expect(await screen.findByText(en.requests.answered)).toBeDefined()
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      questionId: 5,
      text: 'The monthly one',
    })
    expect(agents.every((path) => path === '/api/agents/assist-business')).toBe(true)
  })

  it('sends the deleted test files the owner waives with the answer (#1642)', async () => {
    const calls = serve(
      {
        cards: [
          card({
            column: 'needs_answer',
            question: {
              id: 20,
              text: 'Delete preflight.sh?',
              waivable: ['infra/tests/preflight.sh', 'tests/other.test.ts'],
            },
          }),
        ],
      },
      { 'POST /api/requests/1/answer': { ok: true } },
    )
    render(<Page />)
    expect(await screen.findByText('Delete preflight.sh?')).toBeDefined()
    fireEvent.change(screen.getByLabelText(en.requests.answerLabel), {
      target: { value: 'Delete it.' },
    })
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: en.requests.waiveDeletedTest('infra/tests/preflight.sh'),
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: en.requests.send }))
    expect(await screen.findByText(en.requests.answered)).toBeDefined()
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      questionId: 20,
      text: 'Delete it.',
      waiveDeletedTests: ['infra/tests/preflight.sh'],
    })
  })

  it('lets only the owner mark an answer as a change of scope or acceptance (#1649)', async () => {
    const asked = card({ column: 'needs_answer', question: { id: 21, text: 'Restore it?' } })
    serve({ role: 'pm', cards: [asked] })
    render(<Page />)
    expect(await screen.findByText('Restore it?')).toBeDefined()
    expect(screen.queryByRole('checkbox', { name: en.requests.changesAcceptance })).toBeNull()
    cleanup()
    const calls = serve(
      { role: 'owner', cards: [asked] },
      { 'POST /api/requests/1/answer': { ok: true } },
    )
    render(<Page />)
    expect(await screen.findByText('Restore it?')).toBeDefined()
    fireEvent.change(screen.getByLabelText(en.requests.answerLabel), {
      target: { value: '(a) update the acceptance list.' },
    })
    fireEvent.click(screen.getByRole('checkbox', { name: en.requests.changesAcceptance }))
    fireEvent.click(screen.getByRole('button', { name: en.requests.send }))
    expect(await screen.findByText(en.requests.answered)).toBeDefined()
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      questionId: 21,
      text: '(a) update the acceptance list.',
      changesAcceptance: true,
    })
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
    fireEvent.click(screen.getByRole('button', { name: en.assist.label.request_feature }))
    expect(sent.at(-1)).toContain('kind: request_feature')
    fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
    expect(await screen.findByText(en.requests.form.created(100))).toBeDefined()
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      submissionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      repository: 'paulo/app',
      kind: 'feature',
      title: 'Export to CSV',
      description: 'Done when: a CSV downloads.',
    })
    expect(agents.length).toBeGreaterThan(0)
    expect(agents.every((path) => path === '/api/agents/assist-business')).toBe(true)
  })

  it('creates a request in Brazilian Portuguese: the hints, the criteria and the assistant', async () => {
    serve({})
    render(<Page />, 'pt-BR')
    fireEvent.click(await screen.findByRole('button', { name: ptBR.requests.newRequest }))
    expect(screen.getByText(ptBR.requests.form.scrollHint)).toBeDefined()
    expect(screen.getByText(ptBR.requests.form.hintBug)).toBeDefined()
    fireEvent.change(screen.getByRole('textbox', { name: ptBR.requests.form.titleField }), {
      target: { value: 'A exportação não funciona' },
    })
    fireEvent.click(screen.getByRole('button', { name: ptBR.assist.label.request_bug }))
    expect(sent.at(-1)).toContain('kind: request_bug')
    expect(sent.at(-1)).toContain('language: pt-BR')
    fireEvent.change(screen.getByLabelText(ptBR.requests.form.kind), {
      target: { value: 'feature' },
    })
    expect(screen.getByText(ptBR.requests.form.hintFeature)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: ptBR.assist.label.request_feature }))
    expect(sent.at(-1)).toContain('kind: request_feature')
    expect(sent.at(-1)).toContain('language: pt-BR')
    expect(agents.every((path) => path === '/api/agents/assist-business')).toBe(true)
  })

  it('asks the assistant for a one-sentence bug for a bug report', async () => {
    serve({})
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.newRequest }))
    fireEvent.change(screen.getByRole('textbox', { name: en.requests.form.titleField }), {
      target: { value: 'Export is broken' },
    })
    fireEvent.click(screen.getByRole('button', { name: en.assist.label.request_bug }))
    expect(sent.at(-1)).toContain('kind: request_bug')
  })

  it('lets the creator check an unconfirmed request again, and says when GitHub did not open it', async () => {
    const claim = '00000000-0000-4000-8000-000000000001'
    const calls = serve(
      {
        cards: [
          card({
            taskId: null,
            issueNumber: null,
            opening: 'unconfirmed',
            claim,
            column: 'queued',
          }),
        ],
      },
      { [`POST /api/requests/claims/${claim}`]: { released: true } },
    )
    render(<Page />)
    expect(await screen.findByText(/not confirmed by GitHub yet/)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.requests.checkAgain }))
    expect(await screen.findByText(en.requests.notOpened)).toBeDefined()
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith(claim))).toBe(true)
  })

  it('offers to tell the issue again an answer whose comment was not confirmed', async () => {
    const calls = serve(
      { cards: [card({ column: 'queued', unpostedAnswer: { taskId: 1, questionId: 5 } })] },
      { 'POST /api/requests/1/answer': { commentId: '9' } },
    )
    render(<Page />)
    expect(await screen.findByText(en.requests.answerNotPosted)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.requests.postAgain }))
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ questionId: 5, text: '' }),
    )
  })

  it('shows a priority a label gives outside the ones a PM picks from', async () => {
    serve({ role: 'pm', cards: [card({ priority: 0 })] })
    render(<Page />)
    const select = (await screen.findByLabelText(en.requests.priority)) as HTMLSelectElement
    expect(select.value).toBe('0')
  })

  it('speaks Brazilian Portuguese', async () => {
    serve({ cards: [card({ column: 'needs_answer', stalled: true })] })
    render(<Page />, 'pt-BR')
    expect(
      await screen.findByRole('region', { name: ptBR.requests.columns.needs_answer }),
    ).toBeDefined()
    expect(screen.getByText(ptBR.requests.stalled)).toBeDefined()
    expect(screen.getByRole('region', { name: 'Cancelada' })).toBeDefined()
    expect(screen.getByRole('button', { name: ptBR.requests.newRequest })).toBeDefined()
  })

  it('sends the same submission id when a refused creation is tried again', async () => {
    const calls = serve(
      {},
      { 'POST /api/requests': { status: 502, message: 'GitHub answered 502' } },
    )
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.newRequest }))
    fireEvent.change(screen.getByRole('textbox', { name: en.requests.form.titleField }), {
      target: { value: 'Export' },
    })
    fireEvent.change(screen.getByLabelText(en.requests.form.description), {
      target: { value: 'It breaks.' },
    })
    const create = screen.getByRole('button', { name: en.requests.form.create })
    fireEvent.click(create)
    expect(await screen.findByText('GitHub answered 502')).toBeDefined()
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(create)
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2))
    const [first, second] = calls.filter((c) => c.method === 'POST')
    expect((first.body as { submissionId: string }).submissionId).toBe(
      (second.body as { submissionId: string }).submissionId,
    )
  })

  it('sends a new submission id once what a sent form asks was changed', async () => {
    const calls = serve(
      {},
      { 'POST /api/requests': { status: 502, message: 'GitHub answered 502' } },
    )
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: en.requests.newRequest }))
    const title = screen.getByRole('textbox', { name: en.requests.form.titleField })
    fireEvent.change(title, { target: { value: 'Export' } })
    fireEvent.change(screen.getByLabelText(en.requests.form.description), {
      target: { value: 'It breaks.' },
    })
    const create = screen.getByRole('button', { name: en.requests.form.create })
    fireEvent.click(create)
    expect(await screen.findByText('GitHub answered 502')).toBeDefined()
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false))
    fireEvent.change(title, { target: { value: 'Export to PDF' } })
    fireEvent.click(create)
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2))
    const [first, second] = calls.filter((c) => c.method === 'POST')
    expect((first.body as { submissionId: string }).submissionId).not.toBe(
      (second.body as { submissionId: string }).submissionId,
    )
  })
})

describe('Live review controls', () => {
  it('sends an assisted change request from a supported card', async () => {
    const calls = serve({ cards: [card({ column: 'to_accept', canAskForChanges: true })] })
    render(<Page />)
    fireEvent.click(await screen.findByText(en.requests.askChanges))
    fireEvent.change(screen.getByLabelText(en.requests.changeNote), {
      target: { value: 'Show totals' },
    })
    fireEvent.click(screen.getByRole('button', { name: en.assist.label.answer }))
    expect(agents).toContain('/api/agents/assist-business')
    fireEvent.click(screen.getByText(en.requests.submitChanges))
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        url: '/api/requests/1/review',
        body: { kind: 'changes', note: 'Show totals' },
      }),
    )
  })
  it.each([true, false])(
    'names the reused follow-up when already displayed is %s',
    async (shown) => {
      const review = {
        kind: 'changes',
        number: 89,
        url: 'https://github.com/paulo/app/issues/89',
      } as const
      serve(
        {
          cards: [
            card({
              column: 'to_accept',
              canAskForChanges: true,
              review: shown ? review : undefined,
            }),
          ],
        },
        { 'POST /api/requests/1/review': { ...review, reused: true } },
      )
      render(<Page />)
      fireEvent.click(await screen.findByText(en.requests.askChanges))
      fireEvent.change(screen.getByLabelText(en.requests.changeNote), {
        target: { value: 'One more thing' },
      })
      fireEvent.click(screen.getByText(en.requests.submitChanges))
      expect(await screen.findByText(en.requests.alreadyOpen(89))).toBeDefined()
    },
  )
  it('allows acceptance without composing changes for unsupported sources', async () => {
    const calls = serve({
      role: 'pm',
      cards: [card({ column: 'to_accept', mine: false, canAskForChanges: false })],
    })
    render(<Page />)
    fireEvent.click(await screen.findByText(en.requests.acceptLive))
    expect(screen.queryByText(en.requests.askChanges)).toBeNull()
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        url: '/api/requests/1/review',
        body: { kind: 'accept' },
      }),
    )
  })
  it('shows the acceptance and follow-up link without controls for viewers', async () => {
    serve({
      role: 'viewer',
      cards: [
        card({
          column: 'accepted',
          review: { kind: 'accepted', actor: 'Alice', at: new Date().toISOString() },
        }),
        card({
          taskId: 2,
          issueNumber: 8,
          column: 'to_accept',
          canAskForChanges: true,
          review: { kind: 'changes', number: 9, url: 'https://github.com/paulo/app/issues/9' },
        }),
      ],
    })
    render(<Page />)
    expect(await screen.findByText(/Accepted by Alice on/)).toBeDefined()
    expect(screen.getByText(en.requests.followUp(9)).getAttribute('href')).toBe(
      'https://github.com/paulo/app/issues/9',
    )
    expect(screen.queryByText(en.requests.acceptLive)).toBeNull()
    expect(screen.queryByText(en.requests.askChanges)).toBeNull()
  })
})

it.each(['pm', 'requester', 'viewer', 'owner'] as const)(
  'shows board push controls only to requesters and PMs (%s)',
  async (role) => {
    serve({ role })
    render(<Page />)
    await screen.findByText(en.requests.noRequests)
    if (role === 'pm' || role === 'requester')
      expect(await screen.findByRole('region', { name: en.setup.push.label })).toBeTruthy()
    else expect(screen.queryByRole('region', { name: en.setup.push.label })).toBeNull()
  },
)

it.each([0, 1])('shows confirmed filing progress with private steps and %i live', async (live) => {
  serve({
    role: 'viewer',
    cards: [
      card({
        issueNumber: null,
        url: '',
        taskId: null,
        column: 'needs_answer',
        plan: {
          id: 3,
          confirmed: true,
          status: 'ready',
          total: 5,
          filed: 2,
          live,
          canOpen: false,
          steps: [
            { title: 'Export', issueNumber: 100, column: live ? 'to_accept' : 'queued' },
            { title: 'Import', issueNumber: 101, column: 'queued' },
          ],
        },
      }),
    ],
  })
  render(<Page />)
  expect(await screen.findByText('2 of 5 issues filed')).toBeDefined()
  expect(screen.getByText(`${live} of 5 live`)).toBeDefined()
  expect(screen.queryByText(en.requests.steps)).toBeNull()
  expect(screen.queryByText(en.requests.beingOpened)).toBeNull()
})

it('opens a large request in its focused view', async () => {
  const calls = serve(
    {},
    {
      'POST /api/requests': { planId: 3 },
      'GET /api/requests/plans/3': {
        id: 3,
        status: 'planning',
        goal: 'Export',
        repository: 'paulo/app',
        items: [],
      },
    },
  )
  render(<Page />)
  fireEvent.click(await screen.findByRole('button', { name: en.requests.newRequest }))
  fireEvent.click(screen.getByLabelText(en.requests.large))
  fireEvent.change(screen.getByRole('textbox', { name: en.requests.form.titleField }), {
    target: { value: 'Export' },
  })
  fireEvent.change(screen.getByLabelText(en.requests.form.description), {
    target: { value: 'All reports' },
  })
  fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
  expect(await screen.findByText(en.plans.reading)).toBeDefined()
  expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ large: true })
})

it('offers a single acceptance for a fully live plan', async () => {
  const calls = serve({
    cards: [
      card({
        issueNumber: null,
        url: '',
        column: 'to_accept',
        plan: {
          id: 3,
          confirmed: true,
          status: 'created',
          total: 2,
          filed: 2,
          live: 2,
          canOpen: true,
          steps: [
            { title: 'Export', issueNumber: 101, column: 'to_accept' },
            { title: 'Print', issueNumber: 102, column: 'to_accept' },
          ],
        },
      }),
    ],
  })
  render(<Page />)
  expect(await screen.findByText('2 of 2 live')).toBeDefined()
  fireEvent.click(screen.getByText(en.requests.acceptLive))
  await waitFor(() =>
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/requests/1/review', body: { kind: 'accept' } },
    ]),
  )
})

describe('the active question on one plan card', () => {
  const step = (taskId: number, id: number) =>
    card({
      taskId,
      issueNumber: null,
      url: '',
      column: 'needs_answer',
      question: { id, text: 'Question ' + id },
      plan: {
        id: 42,
        status: 'created',
        confirmed: true,
        canOpen: true,
        total: 2,
        filed: 2,
        live: 0,
        steps: [
          { title: 'Export', issueNumber: 100, column: 'needs_answer' },
          { title: 'Import', issueNumber: 101, column: 'needs_answer' },
        ],
      },
    })
  const changePeriod = () =>
    fireEvent.change(screen.getByLabelText(en.requests.metrics.period), { target: { value: '90' } })
  it('offers a fresh answer after the first step is answered and the board reloads', async () => {
    const board = { cards: [step(1, 5)] }
    const automaticAnswerAt = '2026-12-25T19:44:28Z'
    board.cards[0].question!.automaticAnswerAt = automaticAnswerAt
    const notice = en.requests.automaticAnswer(new Date(automaticAnswerAt).toLocaleString())
    const calls = serve(board, {
      'POST /api/requests/1/answer': { ok: true },
      'POST /api/requests/2/answer': { ok: true },
    })
    render(<Page />)
    fireEvent.change(await screen.findByLabelText(en.requests.answerLabel), {
      target: { value: 'First answer' },
    })
    expect(screen.getByText(notice)).toBeDefined()
    board.cards = [step(2, 6)]
    fireEvent.click(screen.getByText(en.requests.send))
    await screen.findByText('Question 6')
    expect(screen.queryByText(notice)).toBeNull()
    expect(screen.queryByText(en.requests.answered)).toBeNull()
    const field = screen.getByLabelText<HTMLTextAreaElement>(en.requests.answerLabel)
    expect(field.value).toBe('')
    fireEvent.change(field, { target: { value: 'Second answer' } })
    fireEvent.click(screen.getByText(en.requests.send))
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'POST')).toEqual([
        {
          method: 'POST',
          url: '/api/requests/1/answer',
          body: { questionId: 5, text: 'First answer' },
        },
        {
          method: 'POST',
          url: '/api/requests/2/answer',
          body: { questionId: 6, text: 'Second answer' },
        },
      ]),
    )
  })
  it.each([1, 2])('does not carry a draft into the next question on task %i', async (taskId) => {
    const board = { cards: [step(1, 5)], metrics: metrics() }
    serve(board)
    render(<Page />)
    fireEvent.change(await screen.findByLabelText(en.requests.answerLabel), {
      target: { value: 'Not for the next question' },
    })
    board.cards = [step(taskId, 6)]
    changePeriod()
    await screen.findByText('Question 6')
    expect(screen.getByLabelText<HTMLTextAreaElement>(en.requests.answerLabel).value).toBe('')
  })
  it('resets retry errors and posts to the step that owns the unconfirmed answer', async () => {
    const board = {
      cards: [{ ...step(1, 5), unpostedAnswer: { taskId: 1, questionId: 3 } }],
      metrics: metrics(),
    }
    const calls = serve(board, {
      'POST /api/requests/1/answer': { status: 502, message: 'First retry failed' },
      'POST /api/requests/2/answer': { ok: true },
    })
    render(<Page />)
    fireEvent.click(await screen.findByText(en.requests.postAgain))
    await screen.findByText('First retry failed')
    board.cards = [{ ...step(1, 6), unpostedAnswer: { taskId: 2, questionId: 4 } }]
    changePeriod()
    await screen.findByText('Question 6')
    expect(screen.queryByText('First retry failed')).toBeNull()
    fireEvent.click(screen.getByText(en.requests.postAgain))
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        url: '/api/requests/2/answer',
        body: { questionId: 4, text: '' },
      }),
    )
  })
})

describe('delivered requests (#1858)', () => {
  const DAY = 24 * HOUR

  it('says a card that shipped with no request has none to accept, and offers no Accept (#1980)', async () => {
    const shipped = card({
      column: 'accepted',
      versions: ['v1.2.0'],
      unrequested: true,
      canAskForChanges: false,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ role: 'owner', repositories: [], olderLive: 0, cards: [shipped] }),
      ),
    )
    render(<Page />)
    const accepted = await screen.findByRole('region', { name: en.requests.columns.accepted })
    await within(accepted).findByText(shipped.title)
    expect(within(accepted).getByText(en.requests.shippedUnrequested)).toBeDefined()
    expect(screen.queryByRole('button', { name: en.requests.acceptLive })).toBeNull()
    expect(screen.queryByRole('button', { name: en.requests.askChanges })).toBeNull()
  })

  it('moves an accepted card from to accept to accepted, with who and when and no Accept left', async () => {
    const shipped = card({ column: 'to_accept', versions: ['v1.2.0'], canAskForChanges: true })
    const at = new Date(Date.now() - HOUR).toISOString()
    let board: Partial<BusinessBoardView> = { cards: [shipped] }
    const calls: Call[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
        if (method === 'POST') {
          const review = { kind: 'accepted', actor: 'Alice', at } as const
          board = { cards: [{ ...shipped, column: 'accepted', review, canAskForChanges: false }] }
          return Response.json(review)
        }
        return Response.json({ role: 'requester', repositories: [], olderLive: 0, ...board })
      }),
    )
    render(<Page />)
    const toAccept = await screen.findByRole('region', { name: en.requests.columns.to_accept })
    await within(toAccept).findByText(shipped.title)
    fireEvent.click(within(toAccept).getByRole('button', { name: en.requests.acceptLive }))
    const accepted = screen.getByRole('region', { name: en.requests.columns.accepted })
    expect(await within(accepted).findByText(shipped.title)).toBeDefined()
    expect(
      within(accepted).getByText(en.requests.acceptedLive('Alice', new Date(at).toLocaleString())),
    ).toBeDefined()
    expect(within(toAccept).queryByText(shipped.title)).toBeNull()
    expect(screen.queryByRole('button', { name: en.requests.acceptLive })).toBeNull()
    expect(calls).toContainEqual({
      method: 'POST',
      url: '/api/requests/1/review',
      body: { kind: 'accept' },
    })
  })

  it('keeps every card waiting for acceptance, counts them, and marks the ones not reviewed after seven days', async () => {
    serve({
      cards: [
        card({
          title: 'Shipped three weeks ago',
          column: 'to_accept',
          versions: ['v1.0.0'],
          since: new Date(Date.now() - 20 * DAY).toISOString(),
          notReviewedDays: 20,
        }),
        card({
          taskId: 2,
          issueNumber: 8,
          title: 'Accepted yesterday',
          column: 'accepted',
          versions: ['v1.1.0'],
          review: { kind: 'accepted', actor: 'Alice', at: new Date().toISOString() },
        }),
      ],
      olderLive: 2,
    })
    render(<Page />)
    const toAccept = await screen.findByRole('region', { name: en.requests.columns.to_accept })
    expect(await within(toAccept).findByText('Shipped three weeks ago')).toBeDefined()
    expect(within(toAccept).getByText(en.requests.notReviewed(20))).toBeDefined()
    expect(within(toAccept).getByText('1')).toBeDefined()
    expect(within(toAccept).queryByRole('button', { name: en.requests.olderLive(2) })).toBeNull()
    const accepted = screen.getByRole('region', { name: en.requests.columns.accepted })
    expect(within(accepted).getByRole('button', { name: en.requests.olderLive(2) })).toBeDefined()
    expect(within(accepted).queryByText(en.requests.notReviewed(20))).toBeNull()
  })

  it.each([
    ['en', en],
    ['pt-BR', ptBR],
  ] as const)(
    'says production only on a card of the factory’s own repository (%s)',
    async (language, copy) => {
      serve({
        cards: [
          card({
            repository: 'getloopscale/loopfactory',
            title: 'Factory change',
            column: 'to_accept',
            versions: ['v0.47.6'],
            inProduction: true,
          }),
          card({
            taskId: 2,
            issueNumber: 8,
            title: 'Product change',
            column: 'accepted',
            versions: ['v1.2.0'],
            inProduction: false,
          }),
        ],
      })
      render(<Page />, language)
      expect(await screen.findByText(copy.requests.inProductionSince('v0.47.6'))).toBeDefined()
      expect(screen.getByText(copy.requests.publishedIn('v1.2.0'))).toBeDefined()
      expect(screen.queryByText(copy.requests.publishedIn('v0.47.6'))).toBeNull()
      expect(screen.queryByText(copy.requests.inProductionSince('v1.2.0'))).toBeNull()
    },
  )

  it('shows the request sent back for changes inside its follow-up, queued', async () => {
    serve({
      cards: [
        card({
          taskId: null,
          issueNumber: 9,
          title: 'Changes to #7 (v1.2.0)',
          column: 'queued',
          followUpOf: {
            issueNumber: 7,
            title: 'The export button does nothing',
            url: 'https://github.com/paulo/app/issues/7',
            versions: ['v1.2.0'],
            inProduction: false,
          },
        }),
      ],
    })
    render(<Page />)
    const queued = await screen.findByRole('region', { name: en.requests.columns.queued })
    const link = await within(queued).findByText(en.requests.followUpOf('#7', 'v1.2.0'))
    expect(link.getAttribute('href')).toBe('https://github.com/paulo/app/issues/7')
    expect(
      within(screen.getByRole('region', { name: en.requests.columns.to_accept })).queryByText(
        'The export button does nothing',
      ),
    ).toBeNull()
  })
})
