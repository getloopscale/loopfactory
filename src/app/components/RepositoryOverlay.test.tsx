// @vitest-environment jsdom
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RepositoryOverlay } from './RepositoryOverlay'
afterEach(() => {
  cleanup()
  localStorage.removeItem(LANGUAGE_KEY)
  vi.unstubAllGlobals()
})

it('shows evidence and measures and scopes undo to the selected repository and adjustment', async () => {
  const before = { tasks: [1], released: 1, sentBack: 0, red: 0, cost: 3 }
  const entry = {
    id: 5,
    state: 'kept',
    mode: 'auto',
    proposer: 'specialist',
    reason: 'Missing coverage',
    at: new Date().toISOString(),
    change: { kind: 'instruction', role: 'builder', text: 'Test it' },
    evidence: { tasks: [12], findings: [18] },
    before,
    after: before,
  }
  const data = {
    skills: ['builder'],
    checks: [],
    fixes: [],
    instructions: { builder: 'Test it' },
    runLimitMinutes: 30,
    costLimitUsd: 5,
    history: [entry, { ...entry, id: 6, state: 'proposed', evaluation: 'pending' }],
  }
  const fetch = vi.fn(
    async (_path: string, _init?: RequestInit) => new Response(JSON.stringify(data)),
  )
  vi.stubGlobal('fetch', fetch)
  render(<RepositoryOverlay repository="o/r" />)
  expect(await screen.findAllByText(/Tasks 12/)).toHaveLength(2)
  expect(screen.getAllByText(/Findings 18/)).toHaveLength(2)
  expect(screen.getAllByText('Before (1)')).toHaveLength(2)
  expect(screen.getByText('Apply').closest('button')?.disabled).toBe(true)
  fireEvent.click(screen.getByText('Undo'))
  await waitFor(() => expect(fetch.mock.calls[1]?.[0]).toBe('/api/panel/repositories/o/r/overlay'))
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ id: 5, action: 'undo' })
})

it('explains refusals and multiple rollback reasons in Portuguese', async () => {
  localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
  const entry = {
    mode: 'auto',
    proposer: 'person',
    reason: 'Teste',
    at: new Date().toISOString(),
    change: { kind: 'removeCheck', name: 'lint' },
    evidence: { tasks: [1], findings: [] },
  }
  const data = {
    skills: [],
    checks: [],
    fixes: [],
    instructions: {},
    runLimitMinutes: null,
    costLimitUsd: null,
    history: [
      { ...entry, id: 1, state: 'refused', decision: 'check_protected' },
      { ...entry, id: 2, state: 'undone', decision: 'more_red,higher_cost' },
    ],
  }
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(data)))
  render(
    <CopyProvider>
      <RepositoryOverlay repository="o/r" />
    </CopyProvider>,
  )
  expect(await screen.findByText(/não pode remover ou substituir uma verificação/)).toBeTruthy()
  expect(screen.getByText(/Mais verificações falharam/)).toBeTruthy()
  expect(screen.getByText(/O custo por tarefa aumentou/)).toBeTruthy()
})

it('reports unavailable recipe checks instead of displaying defaults', async () => {
  const data = {
    skills: [],
    checks: [],
    checksUnavailable: true,
    inheritedChecks: true,
    fixes: [],
    instructions: {},
    runLimitMinutes: null,
    costLimitUsd: null,
    history: [],
  }
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(data)))
  render(<RepositoryOverlay repository="o/r" />)
  expect(await screen.findByText(/Could not read the repository recipe/)).toBeTruthy()
  expect(screen.queryByText('Recipe or factory defaults')).toBeNull()
})

it.each([
  ['en', 'Evaluation is out of date', 'Apply'],
  ['pt-BR', 'Avaliação desatualizada', 'Aplicar'],
])(
  'explains a stale evaluation and disables application in %s',
  async (language, feedback, apply) => {
    localStorage.setItem(LANGUAGE_KEY, language)
    const data = {
      skills: [],
      checks: [],
      fixes: [],
      instructions: {},
      runLimitMinutes: null,
      costLimitUsd: null,
      history: [
        {
          id: 1,
          state: 'proposed',
          evaluation: 'stale',
          mode: 'auto',
          proposer: 'person',
          reason: 'Coverage',
          at: new Date().toISOString(),
          change: { kind: 'instruction', role: 'builder', text: 'Add tests' },
          evidence: { tasks: [1], findings: [] },
        },
      ],
    }
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(data)))
    render(
      <CopyProvider>
        <RepositoryOverlay repository="o/r" />
      </CopyProvider>,
    )
    const button = await screen.findByRole('button', { name: apply })
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(screen.getByText(new RegExp(feedback))).toBeTruthy()
  },
)

it.each(['en', 'pt-BR'])('shows precise limits and cost changes in %s', async (language) => {
  localStorage.setItem(LANGUAGE_KEY, language)
  const before = { tasks: [1], released: 1, sentBack: 0, red: 0, cost: 0.1 }
  const data = {
    skills: [],
    checks: [],
    fixes: [],
    instructions: {},
    runLimitMinutes: null,
    costLimitUsd: 0.0000002,
    history: [
      {
        id: 1,
        state: 'kept',
        mode: 'auto',
        proposer: 'person',
        reason: 'Budget',
        at: new Date().toISOString(),
        change: { kind: 'costLimit', usd: 0.0000002 },
        evidence: { tasks: [1], findings: [] },
        before,
        after: { ...before, cost: 0.1000002 },
      },
    ],
  }
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(data)))
  render(
    <CopyProvider>
      <RepositoryOverlay repository="o/r" />
    </CopyProvider>,
  )
  expect(await screen.findAllByText(/\$0\.0000002/)).toHaveLength(2)
  expect(screen.getByText('$0.10')).toBeTruthy()
  expect(screen.getByText('$0.1000002')).toBeTruthy()
})
