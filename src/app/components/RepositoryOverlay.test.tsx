// @vitest-environment jsdom
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RepositoryOverlay } from './RepositoryOverlay'
vi.mock('./Assist', () => ({ Assist: () => null }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
it('shows measures, blocks pending factory application and sends repository-scoped undo', async () => {
  const writes: unknown[] = []
  const row = {
    id: 1,
    state: 'kept',
    mode: 'auto',
    proposer: 'specialist',
    identity: 'coach',
    at: new Date().toISOString(),
    change: { kind: 'instruction', role: 'builder', text: 'Test first' },
    why: 'quality',
    evidence: ['task 7'],
    before: { tasks: [1], autonomous: 1, red: 0, sentBack: 0, costUsd: 2 },
  }
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') writes.push(JSON.parse(String(init.body)))
    return Response.json({
      runLimitMinutes: 60,
      checks: [],
      skills: [],
      fixes: ['owner-format'],
      instructions: { builder: 'Test first' },
      proven: [],
      history: [row, { ...row, id: 2, state: 'proposed', evaluation: 'pending', before: null }],
    })
  })
  render(<RepositoryOverlay repository="o/r" />)
  expect(await screen.findByText(/owner-format/)).toBeTruthy()
  expect(screen.getByText(/Released without a person 100%/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Apply' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  await waitFor(() => expect(writes).toEqual([{ repository: 'o/r', id: 1, action: 'undo' }]))
})

it('explains incomplete measurement in both languages', () => {
  expect(en.overlay.window).toContain('remains under measurement')
  expect(ptBR.overlay.window).toContain('continua em medição')
})

it('proposes the chosen proven check by name, shows the decision, and applies a trial', async () => {
  const writes: unknown[] = []
  const proven = ['first', 'second'].map((name) => ({ name, command: 'npm run check' }))
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') writes.push(JSON.parse(String(init.body)))
    const row = {
      id: 5,
      state: 'proposed',
      mode: 'trial',
      proposer: 'person',
      identity: 'owner',
      at: new Date().toISOString(),
      change: { kind: 'addCheck', ...proven[1] },
      why: 'quality',
      evidence: ['task 2'],
    }
    return Response.json({
      runLimitMinutes: 60,
      checks: [],
      skills: [],
      fixes: [],
      instructions: {},
      proven,
      history: writes.length
        ? [row, { ...row, id: 4, state: 'refused', reason: 'Check already exists' }]
        : [],
    })
  })
  render(<RepositoryOverlay repository="o/r" />)
  fireEvent.click(await screen.findByText('Propose adjustment', { selector: 'summary' }))
  fireEvent.change(screen.getByLabelText('Propose adjustment'), { target: { value: 'addCheck' } })
  const option = screen.getByRole('option', { name: /second.*npm run check/ }) as HTMLOptionElement
  fireEvent.change(screen.getByLabelText('Add a proven check'), { target: { value: option.value } })
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'quality' } })
  fireEvent.change(screen.getByLabelText(/Tasks or findings/), { target: { value: 'task 2' } })
  fireEvent.click(screen.getByRole('button', { name: 'Propose adjustment' }))
  expect(await screen.findByText('Check already exists')).toBeTruthy()
  expect(writes[0]).toEqual({
    action: 'propose',
    repository: 'o/r',
    mode: 'trial',
    why: 'quality',
    evidence: ['task 2'],
    change: { kind: 'addCheck', ...proven[1] },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(writes[1]).toEqual({ action: 'apply', repository: 'o/r', id: 5 }))
})

it('requests a sandbox proof without saving a check or proposing an adjustment', async () => {
  const writes: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') writes.push([url, JSON.parse(String(init.body))])
    return Response.json({
      runLimitMinutes: 60,
      checks: [],
      skills: [],
      fixes: [],
      instructions: {},
      proven: [],
      history: [],
      proofStatus: writes.length ? 'proving' : undefined,
    })
  })
  render(<RepositoryOverlay repository="o/r" />)
  fireEvent.click(await screen.findByText('Propose adjustment', { selector: 'summary' }))
  fireEvent.change(screen.getByLabelText('Propose adjustment'), { target: { value: 'addCheck' } })
  fireEvent.change(screen.getByLabelText('Check name'), { target: { value: 'lint' } })
  fireEvent.change(screen.getByLabelText('Check command'), { target: { value: 'npm run lint' } })
  fireEvent.click(screen.getByRole('button', { name: 'Prove without saving' }))
  expect(await screen.findByText(/Proof in progress/)).toBeTruthy()
  expect(writes).toEqual([
    [
      '/api/panel/repositories/o/r/checks/prove',
      { checks: { overlay: [{ name: 'lint', command: 'npm run lint' }] } },
    ],
  ])
})
