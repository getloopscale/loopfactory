// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router'
import { afterEach, it, expect, vi } from 'vitest'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'
import RequestsPage from '../requests/page'
import { announceChange } from '../lib/live'
import PlansPage from './page'
import PlanPage from './[planId]/page'

afterEach(cleanup)
function Destination() {
  const { pathname, search } = useLocation()
  return <p>{pathname + search}</p>
}
it.each([
  ['/plans', '/requests'],
  ['/plans/42', '/requests?plan=42'],
  ['/plans/bad', '/requests'],
])('redirects %s to Requests', async (from, to) => {
  render(
    <MemoryRouter initialEntries={[from]}>
      <Routes>
        <Route path="/plans" element={<PlansPage />} />
        <Route path="/plans/:planId" element={<PlanPage />} />
        <Route path="/requests" element={<Destination />} />
      </Routes>
    </MemoryRouter>,
  )
  expect(await screen.findByText(to)).toBeDefined()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

function redirectedBoard(language: string) {
  localStorage.setItem(LANGUAGE_KEY, language)
  const board = { role: 'owner', repositories: ['o/first', 'o/second'], cards: [], olderLive: 0 }
  const post = vi.fn()
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'POST') {
      post(path, JSON.parse(String(init.body)))
      return Response.json({ planId: 7 })
    }
    return Response.json(board)
  })
  render(
    <CopyProvider>
      <MemoryRouter initialEntries={['/plans']}>
        <Routes>
          <Route path="/plans" element={<PlansPage />} />
          <Route path="/requests" element={<RequestsPage />} />
        </Routes>
      </MemoryRouter>
    </CopyProvider>,
  )
  return { board, post }
}

it('has its heading in Portuguese', async () => {
  redirectedBoard('pt-BR')
  expect(await screen.findByRole('heading', { name: ptBR.requests.title })).toBeDefined()
  expect(await screen.findByText(ptBR.requests.noRequests)).toBeDefined()
  expect(screen.queryByRole('heading', { name: ptBR.plans.heading })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: ptBR.requests.newRequest }))
  expect(screen.getByLabelText(ptBR.requests.large)).toBeDefined()
})

it('has its heading in English', async () => {
  redirectedBoard('en')
  expect(await screen.findByRole('heading', { name: en.requests.title })).toBeDefined()
  expect(await screen.findByText(en.requests.noRequests)).toBeDefined()
  expect(screen.queryByRole('heading', { name: en.plans.heading })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.requests.newRequest }))
  expect(screen.getByLabelText(en.requests.large)).toBeDefined()
})

it('sends the repository the select shows once the chosen one is no longer enabled', async () => {
  const { board, post } = redirectedBoard('en')
  fireEvent.click(await screen.findByRole('button', { name: en.requests.newRequest }))
  const select = screen.getByLabelText(en.requests.form.repository) as HTMLSelectElement
  fireEvent.change(select, { target: { value: 'o/second' } })
  expect(select.value).toBe('o/second')
  fireEvent.click(screen.getByLabelText(en.requests.large))
  fireEvent.change(screen.getByLabelText(en.requests.form.titleField), {
    target: { value: 'Reports' },
  })
  fireEvent.change(screen.getByLabelText(en.requests.form.description), {
    target: { value: 'Split the work into issues' },
  })
  board.repositories = ['o/first']
  announceChange()
  await waitFor(() => expect(select.value).toBe('o/first'))
  expect(select.options).toHaveLength(1)
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      '/api/requests',
      expect.objectContaining({
        large: true,
        repository: 'o/first',
        title: 'Reports',
        description: 'Split the work into issues',
      }),
    ),
  )
  expect(post).toHaveBeenCalledTimes(1)
})
