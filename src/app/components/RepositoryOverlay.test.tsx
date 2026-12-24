// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RepositoryOverlay } from './RepositoryOverlay'
afterEach(() => {
  cleanup()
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
