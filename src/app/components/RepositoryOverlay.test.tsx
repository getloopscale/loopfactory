// @vitest-environment jsdom
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { OverlayView } from '../../shared/overlay'
import { en } from '../lib/copy/en'
import { RepositoryOverlay } from './RepositoryOverlay'
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
it('displays the comparison, holds unevaluated instructions and undoes a kept adjustment', async () => {
  const row: OverlayView['history'][number] = {
    id: 1,
    proposer: 'specialist',
    evidence: { tasks: [1], findings: [] },
    at: new Date().toISOString(),
    mode: 'auto',
    state: 'kept',
    change: { kind: 'instruction', role: 'builder', text: 'Project convention' },
    why: 'Reason',
    reason: null,
    evaluation: null,
    before: { tasks: [1], red: 0, sentBack: 0, autonomous: 1, cost: 2 },
    after: null,
  }
  const view: OverlayView = {
    minutes: 80,
    usd: 5,
    checks: [],
    inherited: false,
    instructions: {},
    fixes: [],
    skills: [],
    history: [row, { ...row, id: 2, state: 'proposed', evaluation: 'pending' }],
  }
  const reload = vi.fn(async () => {})
  const request = vi.fn(async () => new Response('{}'))
  vi.stubGlobal('fetch', request)
  render(<RepositoryOverlay repository="one/repo" view={view} reload={reload} />)
  expect(screen.getAllByText(/100%/)).toHaveLength(2)
  expect(
    (screen.getByRole('button', { name: en.overlay.apply }) as HTMLButtonElement).disabled,
  ).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: en.overlay.undo }))
  await waitFor(() => expect(reload).toHaveBeenCalledOnce())
  expect(request).toHaveBeenCalledWith(
    '/api/panel/overlay',
    expect.objectContaining({
      body: JSON.stringify({ repository: 'one/repo', id: 1, action: 'undo' }),
    }),
  )
})

it('shows inherited checks and discovers checkout skills on demand', async () => {
  const request = vi.fn(
    async (path: string) =>
      new Response(
        JSON.stringify(
          path.includes('skills?')
            ? { entries: [{ source: 'checkout:one/repo', id: 'local-guide', active: ['builder'] }] }
            : { recipe: { checks: [{ name: 'unit', command: 'pnpm test' }] } },
        ),
      ),
  )
  vi.stubGlobal('fetch', request)
  const view: OverlayView = {
    minutes: null,
    usd: null,
    checks: [],
    inherited: true,
    instructions: {},
    fixes: [],
    skills: [],
    history: [],
  }
  render(<RepositoryOverlay repository="one/repo" view={view} reload={async () => {}} />)
  expect(await screen.findByText('pnpm test')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText(en.overlay.checkout))
  expect(await screen.findByText(/local-guide/)).toBeTruthy()
})

it('renders refusals, waiting, rollback and action errors in Brazilian Portuguese', async () => {
  window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
  const row: OverlayView['history'][number] = {
    id: 1,
    proposer: 'specialist',
    change: { kind: 'removeCheck', name: 'lint' },
    why: 'Falhas',
    mode: 'auto',
    at: new Date().toISOString(),
    state: 'refused',
    reason: 'protectedCheck',
    evaluation: null,
    evidence: { tasks: [1], findings: [] },
    before: null,
    after: null,
  }
  const view: OverlayView = {
    checks: [],
    fixes: [],
    inherited: false,
    skills: [],
    instructions: {},
    minutes: null,
    usd: null,
    history: [
      row,
      { ...row, id: 2, state: 'applied', reason: 'waitingBaseline' },
      { ...row, id: 3, state: 'undone', reason: 'moreRed,higherCost' },
    ],
  }
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(JSON.stringify({ error: 'inactive', message: 'English server error' }), {
        status: 409,
      }),
  )
  render(
    <CopyProvider>
      <RepositoryOverlay repository="one/repo" view={view} reload={async () => {}} />
    </CopyProvider>,
  )
  window.localStorage.removeItem(LANGUAGE_KEY)
  expect(screen.getByText(/Não é possível remover ou substituir a verificação lint/)).toBeTruthy()
  expect(screen.getByText(/Aguardando dez tarefas anteriores/)).toBeTruthy()
  expect(screen.getByText(/Mais verificações com falha.*Custo maior por tarefa/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Desfazer' }))
  expect((await screen.findByRole('alert')).textContent).toBe('O ajuste não está ativo.')
})

it('shows an inherited name conflict while a recipe change awaits the next run', async () => {
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        JSON.stringify({
          recipe: { checks: [{ name: 'unit', command: 'npm run original' }] },
        }),
      ),
  )
  const view: OverlayView = {
    minutes: null,
    usd: null,
    checks: [{ name: 'unit', command: 'npm run extra' }],
    inherited: true,
    instructions: {},
    fixes: [],
    skills: [],
    history: [],
  }
  render(<RepositoryOverlay repository="one/repo" view={view} reload={async () => {}} />)
  expect(await screen.findByText('npm run original')).toBeTruthy()
  expect(screen.getByText('npm run extra')).toBeTruthy()
  expect(screen.getByText(en.overlay.reasons.reserved, { exact: false })).toBeTruthy()
})
