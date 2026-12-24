// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CopyProvider, LANGUAGE_KEY, type Language } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'

import Page from '../requests/page'
import Plans from './page'
import Plan from './[planId]/page'

const served = vi.hoisted(() => ({
  plan: { status: 'planning', goal: 'Goal', items: [], repository: 'o/first' },
  repositories: [] as string[],
}))
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('../lib/api', () => api)
vi.mock('loopzero/client', () => ({
  useAgent: () => ({ thread: [], status: 'idle', error: undefined, send: vi.fn(), reset: vi.fn() }),
}))
vi.mock('../lib/live', () => ({
  useResource: (path: string) => ({
    data: path.includes('/plans/')
      ? served.plan
      : { role: 'owner', cards: [], repositories: served.repositories },
    error: undefined,
    reload: () => {},
  }),
}))

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  api.post.mockReset()
  served.repositories = []
})
afterEach(cleanup)

const page = () => (
  <CopyProvider>
    <MemoryRouter>
      <Page />
    </MemoryRouter>
  </CopyProvider>
)

function show(language: Language) {
  window.localStorage.setItem(LANGUAGE_KEY, language)
  return render(page())
}

describe('the Requests page that replaces Plans', () => {
  it('has its heading in Portuguese', () => {
    show('pt-BR')
    expect(screen.getByRole('heading', { name: ptBR.requests.title })).toBeDefined()
    expect(screen.getByText(ptBR.requests.noRequests)).toBeDefined()
  })

  it('has its heading in English', () => {
    show('en')
    expect(screen.getByRole('heading', { name: en.requests.title })).toBeDefined()
    expect(screen.getByText(en.requests.noRequests)).toBeDefined()
  })
})

function WithBack() {
  const location = useLocation()
  return location.search ? <Back /> : <Page />
}
function openForm() {
  fireEvent.click(screen.getByRole('button', { name: en.requests.newRequest }))
  fireEvent.click(screen.getByLabelText(en.requests.large))
  fireEvent.change(screen.getByLabelText(en.requests.form.titleField), {
    target: { value: 'Guide' },
  })
}

function Back() {
  const navigate = useNavigate()
  return <button onClick={() => void navigate(-1)}>Back</button>
}

describe('the unfinished plan objective', () => {
  const objective = '  Add a usage guide.\nInclude examples.  '
  const field = () => screen.getByLabelText<HTMLTextAreaElement>(en.requests.form.description)

  beforeEach(() => {
    served.repositories = ['o/first']
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    render(
      <CopyProvider>
        <MemoryRouter initialEntries={['/requests']}>
          <Link to="/cockpit">Cockpit</Link>
          <Routes>
            <Route path="/requests" element={<WithBack />} />
            <Route path="/cockpit" element={<Back />} />
          </Routes>
        </MemoryRouter>
      </CopyProvider>,
    )
    openForm()
    fireEvent.change(field(), { target: { value: objective } })
  })

  async function goBack() {
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    await screen.findByRole('button', { name: en.requests.newRequest })
    openForm()
  }

  it('restores the unfinished objective after navigating away and back', async () => {
    fireEvent.click(screen.getByText('Cockpit'))
    await goBack()
    expect(field().value).toBe(objective)
  })

  it('keeps the latest objective across navigation when storage is full', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Storage full', 'QuotaExceededError')
    })
    try {
      fireEvent.change(field(), { target: { value: 'Updated usage guide' } })
      fireEvent.click(screen.getByText('Cockpit'))
      await goBack()
      expect(field().value).toBe('Updated usage guide')
      fireEvent.change(field(), { target: { value: '' } })
      fireEvent.click(screen.getByText('Cockpit'))
      await goBack()
      expect(field().value).toBe('')
    } finally {
      write.mockRestore()
    }
  })

  it('does not restore an explicitly cleared objective', async () => {
    fireEvent.change(field(), { target: { value: '' } })
    fireEvent.click(screen.getByText('Cockpit'))
    await goBack()
    expect(field().value).toBe('')
  })

  it('clears the objective after successful plan creation', async () => {
    api.post.mockResolvedValueOnce({ planId: 7 })
    fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
    await goBack()
    expect(field().value).toBe('')
  })

  it('keeps edits made while plan creation is pending', async () => {
    api.post.mockResolvedValueOnce({ planId: 7 })
    fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
    fireEvent.change(field(), { target: { value: 'A newer objective' } })
    await goBack()
    expect(field().value).toBe('A newer objective')
  })

  it('retains the objective when plan creation fails', async () => {
    api.post.mockRejectedValueOnce(new Error('Creation failed'))
    fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
    await screen.findByText('Creation failed')
    fireEvent.click(screen.getByText('Cockpit'))
    await goBack()
    expect(field().value).toBe(objective)
  })
})

it('sends the repository the select shows once the chosen one is no longer enabled', async () => {
  served.repositories = ['o/first', 'o/second']
  api.post.mockResolvedValueOnce({ planId: 7 })
  const { rerender } = show('en')
  openForm()
  const select = screen.getByLabelText<HTMLSelectElement>(en.requests.form.repository)
  fireEvent.change(select, { target: { value: 'o/second' } })
  expect(select.value).toBe('o/second')
  served.repositories = ['o/first']
  rerender(page())
  expect(select.value).toBe('o/first')
  fireEvent.change(screen.getByLabelText(en.requests.form.description), {
    target: { value: 'Split this' },
  })
  fireEvent.click(screen.getByRole('button', { name: en.requests.form.create }))
  await waitFor(() =>
    expect(api.post).toHaveBeenCalledWith(
      '/api/requests',
      expect.objectContaining({ repository: 'o/first', large: true, description: 'Split this' }),
    ),
  )
})
function Destination() {
  const { pathname, search } = useLocation()
  return <p>{pathname + search}</p>
}

it.each([
  ['/plans', '/requests'],
  ['/plans/3', '/requests?plan=3'],
])('redirects %s to Requests', async (from, to) => {
  render(
    <MemoryRouter initialEntries={[from]}>
      <Routes>
        <Route path="/plans" element={<Plans />} />
        <Route path="/plans/:planId" element={<Plan />} />
        <Route path="/requests" element={<Destination />} />
      </Routes>
    </MemoryRouter>,
  )
  expect(await screen.findByText(to)).toBeDefined()
})
