// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CopyProvider, LANGUAGE_KEY, type Language } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'

const served = vi.hoisted(() => ({
  repositories: [] as { fullName: string; enabled: boolean }[],
}))
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('../lib/api', () => api)
vi.mock('loopzero/client', () => ({
  useAgent: () => ({ thread: [], status: 'idle', error: undefined, send: vi.fn(), reset: vi.fn() }),
}))
vi.mock('../lib/live', () => ({
  useResource: (path: string) => ({
    data: path.includes('repositories') ? { repositories: served.repositories } : { plans: [] },
    error: undefined,
    reload: () => {},
  }),
}))

import Page from './page'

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

describe('the plans page', () => {
  it('has its heading in Portuguese', () => {
    show('pt-BR')
    expect(screen.getByRole('heading', { name: ptBR.plans.heading })).toBeDefined()
    expect(screen.getByText(ptBR.plans.none)).toBeDefined()
  })

  it('has its heading in English', () => {
    show('en')
    expect(screen.getByRole('heading', { name: en.plans.heading })).toBeDefined()
    expect(screen.getByText(en.plans.none)).toBeDefined()
  })
})

function Back() {
  const navigate = useNavigate()
  return <button onClick={() => void navigate(-1)}>Back</button>
}

describe('the unfinished plan objective', () => {
  const objective = '  Add a usage guide.\nInclude examples.  '
  const field = () => screen.getByPlaceholderText<HTMLTextAreaElement>(en.plans.goalPlaceholder)

  beforeEach(() => {
    served.repositories = [{ fullName: 'o/first', enabled: true }]
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    render(
      <CopyProvider>
        <MemoryRouter initialEntries={['/plans']}>
          <Link to="/cockpit">Cockpit</Link>
          <Routes>
            <Route path="/plans" element={<Page />} />
            <Route path="/cockpit" element={<Back />} />
            <Route path="/plans/:planId" element={<Back />} />
          </Routes>
        </MemoryRouter>
      </CopyProvider>,
    )
    fireEvent.change(field(), { target: { value: objective } })
  })

  async function goBack() {
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    await screen.findByPlaceholderText(en.plans.goalPlaceholder)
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
    fireEvent.click(screen.getByRole('button', { name: en.plans.make }))
    await goBack()
    expect(field().value).toBe('')
  })

  it('keeps edits made while plan creation is pending', async () => {
    api.post.mockResolvedValueOnce({ planId: 7 })
    fireEvent.click(screen.getByRole('button', { name: en.plans.make }))
    fireEvent.change(field(), { target: { value: 'A newer objective' } })
    await goBack()
    expect(field().value).toBe('A newer objective')
  })

  it('retains the objective when plan creation fails', async () => {
    api.post.mockRejectedValueOnce(new Error('Creation failed'))
    fireEvent.click(screen.getByRole('button', { name: en.plans.make }))
    await screen.findByText('Creation failed')
    fireEvent.click(screen.getByText('Cockpit'))
    await goBack()
    expect(field().value).toBe(objective)
  })
})

describe('the repository a plan is made for', () => {
  it('sends the repository the select shows once the chosen one is no longer enabled', async () => {
    served.repositories = [
      { fullName: 'o/first', enabled: true },
      { fullName: 'o/second', enabled: true },
    ]
    api.post.mockResolvedValue({ planId: 7 })
    const { rerender } = show('en')
    const select = screen.getByRole('combobox', { name: en.plans.repository }) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'o/second' } })
    expect(select.value).toBe('o/second')

    // A later refresh of the list says the owner disabled it.
    served.repositories = [
      { fullName: 'o/first', enabled: true },
      { fullName: 'o/second', enabled: false },
    ]
    rerender(page())
    expect(select.value).toBe('o/first')

    fireEvent.change(screen.getByPlaceholderText(en.plans.goalPlaceholder), {
      target: { value: 'Split the work into issues' },
    })
    fireEvent.click(screen.getByRole('button', { name: en.plans.make }))
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/api/panel/plans', {
        repository: 'o/first',
        goal: 'Split the work into issues',
      }),
    )
  })
})
