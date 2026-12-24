// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepositoriesView } from '../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'

import { NewJob } from './NewJob'

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('../lib/api', () => api)
vi.mock('loopzero/client', () => ({
  useAgent: () => ({ thread: [], status: 'idle', error: undefined, send: vi.fn(), reset: vi.fn() }),
}))

const none: RepositoriesView = {
  repositories: [],
  agents: [],
  installUrl: null,
  installations: [],
  owner: null,
  error: null,
}

beforeEach(() => {
  api.get.mockReset()
})
afterEach(cleanup)

const open = () => {
  render(<NewJob onCreated={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: en.newJob.open }))
}

describe('the new job dialog while it reads the repositories', () => {
  it('says it is loading, and does not tell the owner to enable a repository', () => {
    api.get.mockReturnValue(new Promise(() => {}))
    open()
    expect(screen.getByText(en.newJob.loading)).toBeTruthy()
    expect(screen.queryByText(en.newJob.enableFirst)).toBeNull()
  })

  it('tells the owner to enable a repository once the list came back with none enabled', async () => {
    api.get.mockResolvedValue(none)
    open()
    expect(await screen.findByText(en.newJob.enableFirst)).toBeTruthy()
    expect(screen.queryByText(en.newJob.loading)).toBeNull()
  })

  it('goes back to loading when the dialog is opened again, instead of showing the last answer', async () => {
    api.get.mockResolvedValueOnce(none)
    open()
    expect(await screen.findByText(en.newJob.enableFirst)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.newJob.close }))
    api.get.mockReturnValue(new Promise(() => {}))
    fireEvent.click(screen.getByRole('button', { name: en.newJob.open }))
    expect(await screen.findByText(en.newJob.loading)).toBeTruthy()
    expect(screen.queryByText(en.newJob.enableFirst)).toBeNull()
  })

  it('shows the error and not the loading text when the list cannot be read', async () => {
    api.get.mockRejectedValue(new Error('GitHub is down'))
    open()
    expect(await screen.findByText('GitHub is down')).toBeTruthy()
    expect(screen.queryByText(en.newJob.loading)).toBeNull()
  })
})

describe('the close button of the new job dialog', () => {
  afterEach(() => window.localStorage.clear())

  it.each([
    ['en', en],
    ['pt-BR', ptBR],
  ] as const)('is named in %s', (language, copy) => {
    window.localStorage.setItem(LANGUAGE_KEY, language)
    api.get.mockReturnValue(new Promise(() => {}))
    render(
      <CopyProvider>
        <NewJob onCreated={vi.fn()} />
      </CopyProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: copy.newJob.open }))
    expect(screen.getByRole('button', { name: copy.newJob.close })).toBeTruthy()
  })
})

describe('the repository the new job dialog sends', () => {
  const repos = (...names: [string, boolean][]) =>
    ({
      ...none,
      repositories: names.map(([fullName, enabled]) => ({ fullName, enabled })),
    }) as unknown as RepositoriesView

  async function create(preferred: string, list: RepositoriesView) {
    api.get.mockResolvedValue(list)
    api.post.mockReset()
    api.post.mockResolvedValue({ number: 1, url: 'u', started: true })
    render(<NewJob onCreated={vi.fn()} repository={preferred} />)
    fireEvent.click(screen.getByRole('button', { name: en.newJob.open }))
    const select = (await screen.findByRole('combobox', {
      name: en.newJob.repository,
    })) as HTMLSelectElement
    return select
  }

  it('sends the repository the select shows when the remembered one is no longer enabled', async () => {
    const select = await create('o/gone', repos(['o/gone', false], ['o/first', true]))
    expect(select.value).toBe('o/first')
    await submit()
    expect(api.post).toHaveBeenCalledWith(
      '/api/panel/jobs',
      expect.objectContaining({ repository: 'o/first' }),
    )
  })

  it('requires a selection when the requested draft repository is disabled', async () => {
    api.get.mockResolvedValue(repos(['o/gone', false], ['o/first', true]))
    api.post.mockReset()
    render(<NewJob onCreated={vi.fn()} draft="Review me" repository="o/gone" />)
    fireEvent.click(screen.getByRole('button', { name: en.newJob.open }))
    const select = await screen.findByRole('combobox')
    expect((select as HTMLSelectElement).value).toBe('')
    expect(screen.getByDisplayValue('Review me')).toBeDefined()
    expect(
      (screen.getByRole('button', { name: en.newJob.create }) as HTMLButtonElement).disabled,
    ).toBe(true)
    fireEvent.change(select, { target: { value: 'o/first' } })
    expect(api.post).not.toHaveBeenCalled()
    await submit()
    expect(api.post).toHaveBeenCalledWith('/api/panel/jobs', {
      repository: 'o/first',
      title: 'A job',
      body: 'Review me',
      start: false,
      needsApproval: false,
    })
  })

  it('keeps a remembered repository that is still enabled', async () => {
    const select = await create('o/second', repos(['o/first', true], ['o/second', true]))
    expect(select.value).toBe('o/second')
    await submit()
    expect(api.post).toHaveBeenCalledWith(
      '/api/panel/jobs',
      expect.objectContaining({ repository: 'o/second', start: true }),
    )
  })
})

async function submit() {
  const title = screen.getAllByRole('textbox')[0]!
  fireEvent.change(title, { target: { value: 'A job' } })
  fireEvent.click(screen.getByRole('button', { name: en.newJob.create }))
  await waitFor(() => expect(api.post).toHaveBeenCalled())
}
