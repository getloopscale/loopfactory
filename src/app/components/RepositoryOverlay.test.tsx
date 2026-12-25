// @vitest-environment jsdom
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
