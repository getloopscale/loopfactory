// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ProviderAccountForm } from './ProviderAccount'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('clears the password on submit and lets the owner retry a refusal', async () => {
  const changed = vi.fn()
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ state: 'refused', status: 401, said: 'Denied' }))
    .mockResolvedValueOnce(Response.json({ state: 'saved' }))
  vi.stubGlobal('fetch', send)
  render(
    <ProviderAccountForm
      account={{ provider: 'anthropic', lastFour: '4321', setAt: '2026-12-24T00:00:00Z' }}
      onChanged={changed}
    />,
  )
  expect(screen.getByText(/4321/)).toBeTruthy()
  expect(screen.getByText(/2026/)).toBeTruthy()
  fireEvent.click(screen.getByText('Change account'))
  const field = screen.getByLabelText('Anthropic New API key') as HTMLInputElement
  expect(field.type).toBe('password')
  fireEvent.change(field, { target: { value: 'private-key' } })
  fireEvent.click(screen.getByText('Save key'))
  expect(field.value).toBe('')
  expect(await screen.findByText(/401.*Denied/)).toBeTruthy()
  expect(changed).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: 'replacement' } })
  fireEvent.click(screen.getByText('Save key'))
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect(screen.queryByLabelText('Anthropic New API key')).toBeNull()
  expect(document.body.textContent).not.toContain('replacement')
})

it('resumes polling a pending template build after a reload', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ progress: 'failed' }))
  render(
    <ProviderAccountForm account={{ provider: 'e2b', progress: 'browser' }} onChanged={vi.fn()} />,
  )
  expect(screen.getByText(/browser E2B template/)).toBeTruthy()
  expect(
    await screen.findByText(/previous account is still active/, {}, { timeout: 5000 }),
  ).toBeTruthy()
  expect(screen.getByText('Change account')).toBeTruthy()
})
