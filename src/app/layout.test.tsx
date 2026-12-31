// @vitest-environment jsdom
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import RootLayout from './layout'
import WorkPage from './engineering/page'
import { en } from './lib/copy/en'
import { ptBR } from './lib/copy/pt-BR'
import { announceChange } from './lib/live'

// The shell loads the owner, the counts and the conversations in several requests; on a loaded host they take
// longer than the default second of `waitFor` and `findBy*`, which then fail with "Unable to find" (#1105).
configure({ asyncUtilTimeout: 10_000 })

// The expected text comes from the dictionary of the language the test runs in.
let t = ptBR

type Calls = { url: string; method: string; csrf?: string }[]

function serve(routes: Record<string, unknown>) {
  const calls: Calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      calls.push({
        url,
        method,
        csrf: (init.headers as Record<string, string> | undefined)?.['x-loopzero-action'],
      })
      const body = routes[`${method} ${url}`]
      return new Response(JSON.stringify(body ?? {}), { status: body === undefined ? 404 : 200 })
    }),
  )
  return calls
}

const signedIn = {
  'GET /api/panel/me': { owner: true, name: 'paulo' },
  'GET /api/panel/inbox': { items: [{}, {}] },
  'GET /api/panel/health': { cost: {}, findings: [{}, {}, {}] },
  'GET /api/panel/chats': {
    chats: [
      {
        id: 'a',
        title: 'Fixa',
        pinned: true,
        model: 'openrouter',
        updatedAt: '2026-11-05T10:00:00Z',
      },
      { id: 'b', title: 'Outra', pinned: false, model: 'codex', updatedAt: '2026-11-05T09:00:00Z' },
    ],
  },
  'POST /api/panel/logout': { ok: true },
}

function renderAt(path: string, work: ReactElement = <p>the board</p>) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<RootLayout />}>
          <Route path="/" element={<p>the chat</p>} />
          <Route path="/engineering" element={work} />
          <Route path="/requests" element={work} />
          <Route path="/tasks/:id" element={<p>a task</p>} />
          <Route path="/chat/:chatId" element={<p>a chat</p>} />
          <Route path="/login" element={<p>the login</p>} />
          <Route path="/inbox" element={<p>the inbox</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  window.localStorage.clear()
  window.localStorage.setItem('loopfactory.language', 'pt-BR')
  t = ptBR
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the layout', () => {
  it('shows the menu to the owner, with each place of the factory and what waits', async () => {
    serve(signedIn)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    expect(screen.getByRole('link', { name: t.menu.newChat })).toBeDefined()
    expect(screen.getByRole('link', { name: t.places.board }).getAttribute('href')).toBe(
      '/engineering',
    )
    for (const [name, href] of [
      [t.places.requests, '/requests'],
      [t.places.code, '/code'],
      [t.places.repositories, '/repositories'],
      [t.places.agents, '/agents'],
      [t.places.setup, '/setup'],
    ]) {
      expect(screen.getByRole('link', { name }).getAttribute('href')).toBe(href)
    }
    await waitFor(() =>
      expect(screen.getByRole('link', { name: `${t.places.inbox} 2` })).toBeDefined(),
    )
    expect(screen.getByRole('link', { name: `${t.places.health} 3` })).toBeDefined()
  })

  it('counts the setup items that are not ok on the Setup entry, and nothing while the report is not there', async () => {
    const item = (status: string) => ({ id: status, label: status, status, detail: '' })
    serve({
      ...signedIn,
      'GET /api/panel/setup': { ready: false, items: [item('ok'), item('warn'), item('missing')] },
    })
    renderAt('/')
    const name = `${t.places.setup}, ${t.menu.setupNeedsAttention(2)}`
    const link = await screen.findByRole('link', { name })
    expect(link.querySelector('[data-tone="destructive"]')?.textContent).toBe('2')
    cleanup()
    vi.unstubAllGlobals()
    serve(signedIn)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    expect(screen.getByRole('link', { name: t.places.setup }).textContent).toBe(t.places.setup)
  })

  it('marks the item of the menu the owner is in, and "Novo chat" only on the empty conversation', async () => {
    serve(signedIn)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    const current = () =>
      screen
        .getAllByRole('link')
        .filter((l) => l.getAttribute('aria-current') === 'page')
        .map((l) => l.textContent?.replace(/\d+$/, '').trim())
    expect(current()).toEqual([t.menu.newChat])
    fireEvent.click(screen.getByRole('link', { name: t.places.board }))
    await waitFor(() => expect(screen.getByText('the board')).toBeDefined())
    expect(current()).toEqual([t.places.board])
    fireEvent.click(screen.getByRole('link', { name: new RegExp(t.places.inbox) }))
    await waitFor(() => expect(screen.getByText('the inbox')).toBeDefined())
    expect(current()).toEqual([t.places.inbox])
  })

  it('keeps a page inside a place under it: a task is still on the board, a conversation is no place', async () => {
    serve(signedIn)
    renderAt('/tasks/7')
    await waitFor(() => expect(screen.getByText('a task')).toBeDefined())
    expect(screen.getByRole('link', { name: t.places.board }).getAttribute('aria-current')).toBe(
      'page',
    )
    expect(
      screen.getByRole('link', { name: t.menu.newChat }).getAttribute('aria-current'),
    ).toBeNull()
    cleanup()
    renderAt('/chat/b')
    await waitFor(() => expect(screen.getByText('a chat')).toBeDefined())
    expect(
      screen.getByRole('link', { name: t.places.board }).getAttribute('aria-current'),
    ).toBeNull()
    expect(
      screen.getByRole('link', { name: t.menu.newChat }).getAttribute('aria-current'),
    ).toBeNull()
    const row = await screen.findByRole('link', { name: 'Outra' })
    expect(row.getAttribute('aria-current')).toBe('page')
    expect(row.parentElement?.className).toContain('font-medium')
  })

  it('lists the conversations, the pinned ones apart, and links each to its address', async () => {
    serve(signedIn)
    renderAt('/')
    await waitFor(() => expect(screen.getByRole('link', { name: 'Fixa' })).toBeDefined())
    expect(screen.getByText(t.menu.pinned)).toBeDefined()
    expect(screen.getByText(t.menu.recent)).toBeDefined()
    expect(screen.getByRole('link', { name: 'Outra' }).getAttribute('href')).toBe('/chat/b')
  })

  it('filters the conversations from the search box', async () => {
    serve(signedIn)
    renderAt('/')
    // Both conversations must be listed before filtering; on a loaded host the default 1 s wait is too short.
    await waitFor(
      () => {
        expect(screen.getByRole('link', { name: 'Fixa' })).toBeDefined()
        expect(screen.getByRole('link', { name: 'Outra' })).toBeDefined()
      },
      { timeout: 10_000 },
    )
    fireEvent.click(screen.getByRole('button', { name: t.menu.searchChats }))
    fireEvent.change(screen.getByLabelText(t.menu.searchInChats), { target: { value: 'out' } })
    expect(screen.queryByRole('link', { name: 'Fixa' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Outra' })).toBeDefined()
    fireEvent.change(screen.getByLabelText(t.menu.searchInChats), { target: { value: 'zzz' } })
    expect(screen.getByText(t.menu.noneFound)).toBeDefined()
  }, 15_000)

  it('folds the menu into a strip of icons, remembers it, and brings the menu back', async () => {
    serve(signedIn)
    renderAt('/')
    await waitFor(() => expect(screen.getByRole('link', { name: t.places.board })).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: t.menu.hide }))
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
    expect(screen.getByRole('complementary', { name: t.menu.folded })).toBeDefined()
    expect(screen.queryByText(t.menu.recent)).toBeNull()
    expect(window.localStorage.getItem('loopfactory.menu.hidden')).toBe('1')
    fireEvent.click(screen.getByRole('button', { name: t.menu.show }))
    expect(screen.getByRole('complementary', { name: t.menu.label })).toBeDefined()
    expect(screen.getByText(t.menu.recent)).toBeDefined()
    expect(window.localStorage.getItem('loopfactory.menu.hidden')).toBe('0')
  })

  it("opens the menu with the search box showing when the strip's search is pressed", async () => {
    window.localStorage.setItem('loopfactory.menu.hidden', '1')
    serve(signedIn)
    renderAt('/')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: t.menu.searchChats })).toBeDefined(),
    )
    fireEvent.click(screen.getByRole('button', { name: t.menu.searchChats }))
    expect(screen.getByLabelText(t.menu.searchInChats)).toBeDefined()
  })

  it('starts as a strip when the owner left the menu folded, and a plain return of the menu has no search box', async () => {
    window.localStorage.setItem('loopfactory.menu.hidden', '1')
    serve(signedIn)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    expect(screen.getByRole('complementary', { name: t.menu.folded })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: t.menu.show }))
    expect(screen.queryByLabelText(t.menu.searchInChats)).toBeNull()
  })

  it('has two tabs, and the second one is selected on the pages of the factory', async () => {
    serve(signedIn)
    renderAt('/inbox')
    await waitFor(() => expect(screen.getByText('the inbox')).toBeDefined())
    expect(screen.getByRole('tab', { name: t.topBar.work }).getAttribute('aria-selected')).toBe(
      'true',
    )
    expect(screen.getByRole('tab', { name: t.topBar.chat }).getAttribute('aria-selected')).toBe(
      'false',
    )
  })

  it('sends someone who is not signed in to the login, and shows no menu', async () => {
    serve({
      'GET /api/panel/me': { owner: false },
      'GET /api/panel/inbox': { items: [] },
      'GET /api/panel/health': { findings: [] },
    })
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the login')).toBeDefined())
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
    expect(screen.queryByRole('button', { name: t.menu.account })).toBeNull()
  })

  it("shows a person on the owner's list the business board after the callback, and asks nothing of the owner's panel (#1192, #1193)", async () => {
    const calls = serve({
      'GET /api/panel/me': { owner: false, role: 'pm' },
      'GET /api/requests': { role: 'pm', cards: [], repositories: [] },
      'POST /api/panel/logout': { ok: true },
    })
    renderAt('/')
    await waitFor(() => expect(screen.getByText(t.layout.personTitle)).toBeDefined())
    expect(screen.getByText(t.layout.personRole(t.setup.people.roles.pm))).toBeDefined()
    await waitFor(() => expect(screen.getByText(t.requests.noRequests)).toBeDefined())
    // The person's shell is as tall as the window and never scrolls: the board takes what the title leaves, however
    // short the window, and its columns scroll (#1237).
    const shell = screen.getByTestId('person-shell')
    expect(shell.className).toContain('h-screen')
    expect(shell.className).toContain('overflow-hidden')
    const board = shell.querySelector('[data-layout="board"]')!
    expect(board.parentElement!.parentElement).toBe(shell)
    expect(board.parentElement!.className.split(' ')).toEqual(
      expect.arrayContaining(['min-h-0', 'flex-1']),
    )
    expect(board.className).not.toMatch(/\bmin-h-(?!0\b)|100vh/)
    expect(screen.queryByText('the login')).toBeNull()
    expect(screen.queryByText('the chat')).toBeNull()
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
    expect([...new Set(calls.map((c) => c.url))]).toEqual(['/api/panel/me', '/api/requests'])

    fireEvent.click(screen.getByRole('button', { name: t.layout.signOut }))
    await waitFor(() => expect(calls.some((c) => c.url === '/api/panel/logout')).toBe(true))
  })

  it.each([
    ['/plans', '/requests'],
    ['/plans/3', '/requests?plan=3'],
  ])('redirects requester navigation from %s inside the signed-in shell', async (from, to) => {
    serve({
      'GET /api/panel/me': { owner: false, role: 'requester' },
      'GET /api/requests': { role: 'requester', cards: [], repositories: [] },
      'GET /api/requests/plans/3': {
        id: 3,
        status: 'planning',
        goal: 'Export',
        repository: 'paulo/app',
        items: [],
      },
    })
    function Location() {
      const { pathname, search } = useLocation()
      return <p>{pathname + search}</p>
    }
    render(
      <MemoryRouter initialEntries={['/']}>
        <Link to={from}>Old bookmark</Link>
        <Location />
        <Routes>
          <Route path="*" element={<RootLayout />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByTestId('person-shell')
    fireEvent.click(screen.getByText('Old bookmark'))
    expect(await screen.findByText(to)).toBeDefined()
    expect(
      await screen.findByText(from === '/plans' ? t.requests.noRequests : t.plans.reading),
    ).toBeDefined()
  })

  it('keeps the focused request inside the bounded requester shell', async () => {
    serve({
      'GET /api/panel/me': { owner: false, role: 'requester' },
      'GET /api/requests/plans/3': {
        id: 3,
        status: 'ready',
        repository: 'paulo/app',
        goal: 'Export',
        items: Array.from({ length: 10 }, (_, id) => ({
          id,
          title: 'Step ' + id,
          body: 'Details',
          selected: true,
          issueNumber: null,
        })),
      },
    })
    renderAt('/requests?plan=3')
    const button = await screen.findByRole('button', { name: t.requests.confirmSteps })
    const focus = button.closest('[data-request-plan]')!
    expect(focus.className.split(' ')).toEqual(
      expect.arrayContaining(['h-full', 'min-h-0', 'overflow-y-auto']),
    )
    expect(focus.parentElement!.parentElement).toBe(screen.getByTestId('person-shell'))
    expect(await screen.findByLabelText(t.plans.titleOf(10))).toBeDefined()
  })

  it("gives the owner's business board the height the frame leaves, so only its columns scroll (#1237)", async () => {
    serve(signedIn)
    renderAt('/requests', <div data-testid="requests-board">the requests</div>)
    const board = await screen.findByTestId('requests-board')
    const frame = board.parentElement!
    expect(frame.className.split(' ')).toEqual(expect.arrayContaining(['h-full', 'flex-col']))
    expect(frame.parentElement!.tagName).toBe('MAIN')
    expect(frame.className).not.toMatch(/\bmin-h-(?!0\b)|100vh/)
  })

  it('shows a viewer the business board with their role, and nothing of the owner (#1238)', async () => {
    const calls = serve({
      'GET /api/panel/me': { owner: false, role: 'viewer' },
      'GET /api/requests': { role: 'viewer', cards: [], repositories: [] },
    })
    renderAt('/')
    await waitFor(() => expect(screen.getByText(t.layout.personTitle)).toBeDefined())
    expect(screen.getByText(t.layout.personRole(t.setup.people.roles.viewer))).toBeDefined()
    await waitFor(() => expect(screen.getByText(t.requests.noRequests)).toBeDefined())
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
    expect([...new Set(calls.map((c) => c.url))]).toEqual(['/api/panel/me', '/api/requests'])
  })

  it('takes a signed-in person off the login page', async () => {
    serve({ 'GET /api/panel/me': { owner: false, role: 'requester' } })
    renderAt('/login')
    await waitFor(() => expect(screen.getByText(t.layout.personTitle)).toBeDefined())
    expect(screen.queryByText('the login')).toBeNull()
  })

  it('shows the login itself without bouncing, and shows loading until it knows who is there', async () => {
    serve({ 'GET /api/panel/me': { owner: false } })
    renderAt('/login')
    await waitFor(() => expect(screen.getByText('the login')).toBeDefined())
    cleanup()

    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    )
    renderAt('/')
    expect(screen.getByText(t.layout.loading)).toBeDefined()
  })

  it('signs out through the server, with the header it asks for, and goes to the login', async () => {
    const calls = serve(signedIn)
    renderAt('/inbox')
    const slow = { timeout: 10_000 }
    await waitFor(
      () => expect(screen.getByRole('button', { name: t.menu.account })).toBeDefined(),
      slow,
    )

    fireEvent.keyDown(screen.getByRole('button', { name: t.menu.account }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitem', { name: t.menu.signOut }))

    await waitFor(() => expect(calls.some((c) => c.url === '/api/panel/logout')).toBe(true), slow)
    expect(calls.find((c) => c.url === '/api/panel/logout')).toMatchObject({
      method: 'POST',
      csrf: '1',
    })
    await waitFor(() => expect(screen.getByText('the login')).toBeDefined(), slow)
  }, 40_000)

  it('shows the menu in English and in pt-BR, with the items of each', async () => {
    for (const [language, copy] of [
      ['en', en],
      ['pt-BR', ptBR],
    ] as const) {
      window.localStorage.setItem('loopfactory.language', language)
      serve(signedIn)
      renderAt('/')
      await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
      expect(screen.queryByRole('link', { name: copy.places.plans })).toBeNull()
      for (const name of Object.values(copy.places).filter((name) => name !== copy.places.plans))
        expect(screen.getByRole('link', { name: new RegExp(name) })).toBeDefined()
      expect(screen.getByRole('link', { name: copy.menu.newChat })).toBeDefined()
      cleanup()
    }
  })

  it('switches the language from the top bar, and the menu changes with it', async () => {
    serve(signedIn)
    renderAt('/')
    await waitFor(() => expect(screen.getByRole('link', { name: ptBR.places.board })).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: ptBR.topBar.switchLanguage }))
    expect(screen.getByRole('link', { name: en.places.board })).toBeDefined()
    expect(screen.queryByRole('link', { name: ptBR.places.board })).toBeNull()
    expect(window.localStorage.getItem('loopfactory.language')).toBe('en')
  })
})

describe('the panel API before a session exists (#1106)', () => {
  type Source = { url: string; closed: boolean }
  function fakeSources() {
    const opened: Source[] = []
    vi.stubGlobal(
      'EventSource',
      class {
        static CLOSED = 2
        closed = false
        url: string
        close() {
          this.closed = true
        }
        constructor(url: string) {
          this.url = url
          opened.push(this)
        }
      },
    )
    return opened
  }
  const protectedCalls = (calls: Calls) =>
    calls.filter((c) => c.url.startsWith('/api/panel/') && c.url !== '/api/panel/me')

  afterEach(() => {
    vi.useRealTimers()
  })

  it('asks only who is there once on the signed-out login, polls nothing and opens no stream', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const sources = fakeSources()
    const calls = serve({ 'GET /api/panel/me': { owner: false } })
    renderAt('/login')
    await waitFor(() => expect(screen.getByText('the login')).toBeDefined())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(calls.map((c) => c.url)).toEqual(['/api/panel/me'])
    expect(sources).toHaveLength(0)
  })

  it('asks nothing else while it does not yet know who is there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const sources = fakeSources()
    const fetchMock = vi.fn((_url: string) => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    renderAt('/')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/panel/me'])
    expect(sources).toHaveLength(0)
  })

  it('loads the shell and opens the stream once the owner is known', async () => {
    const sources = fakeSources()
    const calls = serve(signedIn)
    renderAt('/')
    await waitFor(() => {
      const urls = calls.map((c) => c.url)
      for (const url of ['inbox', 'health', 'pulse', 'repositories', 'setup', 'chats']) {
        expect(urls).toContain(`/api/panel/${url}`)
      }
    })
    expect(sources.map((s) => s.url)).toEqual(['/api/panel/stream'])
  })

  it('stops reading the panel and closes the stream after signing out', async () => {
    const sources = fakeSources()
    const routes: Record<string, unknown> = { ...signedIn }
    const calls = serve(routes)
    renderAt('/inbox')
    const slow = { timeout: 10_000 }
    await waitFor(
      () => expect(screen.getByRole('button', { name: t.menu.account })).toBeDefined(),
      slow,
    )
    await waitFor(() => expect(sources).toHaveLength(1))

    routes['GET /api/panel/me'] = { owner: false }
    fireEvent.keyDown(screen.getByRole('button', { name: t.menu.account }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitem', { name: t.menu.signOut }))
    await waitFor(() => expect(screen.getByText('the login')).toBeDefined(), slow)
    await waitFor(() => expect(sources[0]!.closed).toBe(true))

    vi.useFakeTimers({ shouldAdvanceTime: true })
    const before = protectedCalls(calls).length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(protectedCalls(calls)).toHaveLength(before)
    expect(sources).toHaveLength(1)
  }, 40_000)
})

describe('the status bar and the setup', () => {
  const item = (status: string) => ({ id: status, label: status, status, detail: '' })
  const noFindings = { ...signedIn, 'GET /api/panel/health': { cost: {}, findings: [] } }
  const bar = () => screen.getByRole('contentinfo', { name: t.statusBar.label })

  it('links to Setup and never says healthy when the setup is not ready', async () => {
    serve({ ...noFindings, 'GET /api/panel/setup': { ready: false, items: [item('missing')] } })
    renderAt('/')
    const link = await screen.findByRole('link', { name: t.statusBar.setupMissing })
    expect(link.getAttribute('href')).toBe('/setup')
    expect(bar().textContent).not.toContain(t.statusBar.healthy)
  })

  it('counts only what the owner must decide: 3 decisions, 5 alerts and 6 retryable failures show 3 (#1965)', async () => {
    const card = (id: number, stage: string, retryable: string | null = null) => ({
      id,
      repository: 'o/r',
      issueNumber: id,
      title: 'T',
      stage,
      costUsd: 0,
      retryable,
    })
    const of = (id: number, kind: string, stage: string, retryable: string | null = null) => ({
      task: card(id, stage, retryable),
      kind,
      summary: 's',
      coordinatorReason: null,
      at: `2026-12-31T14:${String(id).padStart(2, '0')}:00Z`,
    })
    const items = [
      of(1, 'question', 'waiting'),
      of(2, 'handoff', 'handoff'),
      of(3, 'failed', 'failed'),
      ...[4, 5, 6, 7, 8].map((id) => of(id, 'main_red', 'released')),
      ...[9, 10, 11, 12, 13, 14].map((id) => of(id, 'failed', 'failed', 'blocked')),
    ]
    serve({ ...noFindings, 'GET /api/panel/inbox': { items } })
    renderAt('/')
    await waitFor(() => expect(bar().textContent).toContain(t.statusBar.waiting(3)))
    expect(screen.getByRole('link', { name: `${t.places.inbox} 3` })).toBeDefined()
  })

  it('still counts the findings beside the setup that is missing', async () => {
    serve({ ...signedIn, 'GET /api/panel/setup': { ready: false, items: [item('missing')] } })
    renderAt('/')
    await screen.findByRole('link', { name: t.statusBar.setupMissing })
    await waitFor(() => expect(bar().textContent).toContain(t.statusBar.wrong(3)))
  })

  it('says healthy for a ready setup, even with an optional warning', async () => {
    serve({ ...noFindings, 'GET /api/panel/setup': { ready: true, items: [item('warn')] } })
    renderAt('/')
    await waitFor(() => expect(bar().textContent).toContain(t.statusBar.healthy))
    expect(screen.queryByRole('link', { name: t.statusBar.setupMissing })).toBeNull()
  })

  it('says nothing about health while the setup loads or after its read failed', async () => {
    const pending = new Promise<Response>(() => {})
    serve(noFindings)
    const served = vi.mocked(fetch)
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) =>
        url === '/api/panel/setup' ? pending : served(url, init),
      ),
    )
    renderAt('/')
    await waitFor(() => expect(bar().textContent).toContain(t.statusBar.setupUnknown))
    expect(bar().textContent).not.toContain(t.statusBar.healthy)
    cleanup()
    vi.unstubAllGlobals()

    serve(noFindings)
    renderAt('/')
    await waitFor(() => expect(bar().textContent).toContain(t.statusBar.setupUnknown))
    expect(bar().textContent).not.toContain(t.statusBar.healthy)
  })
})

describe('the language of the panel', () => {
  const board = (calls: Calls) => calls.filter((c) => c.url === '/api/panel/tasks').length

  it('is the one saved on the server, over what the browser kept', async () => {
    serve({ ...signedIn, 'GET /api/panel/me': { owner: true, name: 'paulo', language: 'en' } })
    renderAt('/')
    await waitFor(() => expect(screen.getByRole('link', { name: en.places.board })).toBeDefined())
    expect(screen.queryByRole('link', { name: ptBR.places.board })).toBeNull()
  })

  it('changes the menu and the column titles, saves the choice, and asks for no tasks again', async () => {
    const calls = serve({
      ...signedIn,
      'GET /api/panel/me': { owner: true, name: 'paulo', language: 'en' },
      // The board reads why each task waits from the inbox, so its items are whole here.
      'GET /api/panel/inbox': { items: [] },
      'GET /api/panel/tasks': {
        tasks: [
          {
            id: 1,
            repository: 'paulo/app',
            issueNumber: 7,
            title: 'Add truncate',
            stage: 'intake',
            column: 'queued',
            costUsd: 0,
            attempts: 0,
            createdAt: '2026-11-04T10:00:00Z',
            updatedAt: '2026-11-04T10:00:00Z',
          },
        ],
      },
      'PUT /api/panel/language': { language: 'pt-BR' },
    })
    renderAt('/engineering', <WorkPage />)
    await waitFor(() => expect(screen.getByRole('region', { name: en.lanes.todo })).toBeDefined())
    const before = board(calls)
    expect(before).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: en.topBar.switchLanguage }))

    await waitFor(() => expect(screen.getByRole('region', { name: ptBR.lanes.todo })).toBeDefined())
    expect(screen.getByRole('link', { name: ptBR.places.requests })).toBeDefined()
    expect(screen.queryByRole('region', { name: en.lanes.todo })).toBeNull()
    await waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({ url: '/api/panel/language', method: 'PUT' }),
      ),
    )
    expect(board(calls)).toBe(before)
  })
})

describe('the owner is told when something waits', () => {
  const entry = (id: number, summary = `pergunta ${id}`) => ({
    task: { id, repository: 'o/r', issueNumber: id, title: 'T', stage: 'waiting', costUsd: 0 },
    kind: 'question',
    summary,
    at: '2026-11-05T10:00:00Z',
  })

  class FakeNotification {
    static permission: NotificationPermission = 'granted'
    static made: FakeNotification[] = []
    static requestPermission = vi.fn()
    onclick: (() => void) | null = null
    constructor(
      public title: string,
      public options?: NotificationOptions,
    ) {
      FakeNotification.made.push(this)
    }
  }

  function setup(focused: boolean, permission: NotificationPermission) {
    FakeNotification.made = []
    FakeNotification.permission = permission
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    vi.stubGlobal('Notification', FakeNotification)
    vi.spyOn(document, 'hasFocus').mockReturnValue(focused)
    const routes: Record<string, unknown> = { ...signedIn, 'GET /api/panel/inbox': { items: [] } }
    const calls = serve(routes)
    // The inbox is read only once the owner is known: a change given before that first read is no change.
    return async (items: unknown[]) => {
      await waitFor(() => expect(calls.some((c) => c.url === '/api/panel/inbox')).toBe(true))
      routes['GET /api/panel/inbox'] = { items }
      act(() => announceChange())
    }
  }

  afterEach(() => vi.restoreAllMocks())

  it('puts the count in the title and a dot on the favicon', async () => {
    serve({ ...signedIn, 'GET /api/panel/inbox': { items: [entry(1), entry(2)] } })
    renderAt('/')
    await waitFor(() => expect(document.title).toBe('(2) LoopFactory'))
    expect(document.querySelector('link[rel="icon"]')?.getAttribute('href')).toBe(
      '/favicon-attention.svg',
    )
    cleanup()
    serve({ ...signedIn, 'GET /api/panel/inbox': { items: [] } })
    renderAt('/')
    await waitFor(() => expect(document.title).toBe('LoopFactory'))
    expect(document.querySelector('link[rel="icon"]')?.getAttribute('href')).toBe('/favicon.svg')
  })

  it('holds the announcement in a live region outside the menu', async () => {
    const give = setup(true, 'default')
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    await give([entry(1)])
    const live = await screen.findByTestId('attention-live')
    await waitFor(() => expect(live.textContent).toBe(ptBR.attention.one('pergunta 1')))
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.closest('nav, aside')).toBeNull()
  })

  it('notifies without focus when allowed, and a click opens the task', async () => {
    const give = setup(false, 'granted')
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    await give([entry(1)])
    await waitFor(() => expect(FakeNotification.made).toHaveLength(1))
    expect(FakeNotification.made[0]?.options?.body).toBe('pergunta 1')
    expect(FakeNotification.made[0]?.title).toBe('LoopFactory')
    await give([entry(1)])
    expect(FakeNotification.made).toHaveLength(1)
    act(() => FakeNotification.made[0]?.onclick?.())
    await waitFor(() => expect(screen.getByText('a task')).toBeDefined())
  })

  it('shows a toast with a link instead, when the window has focus', async () => {
    const give = setup(true, 'granted')
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    await give([entry(3)])
    const link = await screen.findByRole('link', { name: ptBR.attention.openTask })
    expect(link.getAttribute('href')).toBe('/tasks/3')
    expect(FakeNotification.made).toHaveLength(0)
  })

  it.each(['default', 'denied'] as const)(
    'makes no notification when permission is %s',
    async (permission) => {
      const give = setup(false, permission)
      renderAt('/')
      await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
      await give([entry(1)])
      await waitFor(() => expect(document.title).toBe('(1) LoopFactory'))
      expect(FakeNotification.made).toHaveLength(0)
      expect(FakeNotification.requestPermission).not.toHaveBeenCalled()
    },
  )
})

function widthOf(px: number) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: px >= Number(/min-width: (\d+)px/.exec(query)?.[1]),
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  )
}

describe('the layout on a phone', () => {
  it('shows no menu until the button is pressed, and closes it after a navigation', async () => {
    serve(signedIn)
    widthOf(390)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
    expect(screen.queryByRole('navigation', { name: t.menu.main })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t.topBar.openMenu }))
    expect(screen.getByRole('complementary', { name: t.menu.label })).toBeDefined()
    fireEvent.click(screen.getByRole('link', { name: t.places.board }))
    await waitFor(() => expect(screen.getByText('the board')).toBeDefined())
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
  })

  it('closes the menu on Escape and on a tap outside it', async () => {
    serve(signedIn)
    widthOf(390)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: t.topBar.openMenu }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t.topBar.openMenu }))
    fireEvent.click(screen.getByRole('button', { name: t.topBar.closeMenu }))
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
  })

  it('keeps the rail on a tablet and the menu beside the page on a desk', async () => {
    serve(signedIn)
    widthOf(800)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    expect(screen.queryByRole('button', { name: t.topBar.openMenu })).toBeNull()
    expect(screen.queryByRole('complementary', { name: t.menu.label })).toBeNull()
  })
})

describe('installing the panel', () => {
  const stubMedia = (standalone: boolean) =>
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        // A desk-wide window, so the menu is beside the page; only the display mode varies.
        matches: query.includes('min-width') || standalone,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    )
  const firePrompt = () => {
    const prompt = vi.fn(async () => undefined)
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt })
    window.dispatchEvent(event)
    return { prompt, event }
  }

  it('offers the entry after beforeinstallprompt and calls the prompt', async () => {
    serve(signedIn)
    stubMedia(false)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    expect(screen.queryByRole('button', { name: t.menu.install })).toBeNull()
    let fired!: ReturnType<typeof firePrompt>
    act(() => {
      fired = firePrompt()
    })
    expect(fired.event.defaultPrevented).toBe(true)
    fireEvent.click(await screen.findByRole('button', { name: t.menu.install }))
    expect(fired.prompt).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: t.menu.install })).toBeNull()
  })

  it('shows no entry in standalone mode', async () => {
    serve(signedIn)
    stubMedia(true)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    act(() => {
      firePrompt()
    })
    expect(screen.queryByRole('button', { name: t.menu.install })).toBeNull()
  })

  it('registers the worker only in a secure context that has one', async () => {
    serve(signedIn)
    stubMedia(false)
    const register = vi.fn(async () => undefined)
    vi.stubGlobal('isSecureContext', true)
    Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true })
    renderAt('/')
    await waitFor(() => expect(register).toHaveBeenCalledWith('/sw.js'))
    cleanup()
    register.mockClear()
    vi.stubGlobal('isSecureContext', false)
    renderAt('/')
    await waitFor(() => expect(screen.getByText('the chat')).toBeDefined())
    expect(register).not.toHaveBeenCalled()
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })
})
