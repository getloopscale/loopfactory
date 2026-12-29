// @vitest-environment jsdom
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { MachineKeyView } from '../../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../../lib/copy'
import { en } from '../../lib/copy/en'

import Page from './page'

vi.mock('../../components/Assist', () => ({
  Assist: ({ kind, context }: { kind: string; context?: string }) => (
    <span data-testid="assist" data-kind={kind} data-context={context} />
  ),
}))

window.localStorage.setItem(LANGUAGE_KEY, 'en')
const render = (ui: ReactElement) =>
  rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })
const m = en.setup.machineKeys

const KEY_VALUE = 'lfk_' + 'v'.repeat(43)
const ROUND: MachineKeyView = {
  id: 3,
  name: 'staging round',
  scope: 'release_check',
  createdAt: '2026-12-29T10:00:00.000Z',
  expiresAt: '2027-01-28T10:00:00.000Z',
  revokedAt: null,
  lastUsedAt: null,
  state: 'active',
}

/** The API: the list, a creation that answers the key once, and a record of every call that changes it. */
function api(keys: MachineKeyView[]) {
  const calls: { method: string; url: string; body?: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET') return new Response(JSON.stringify({ keys }), { status: 200 })
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, url, body })
      if (method === 'POST')
        return new Response(
          JSON.stringify({
            key: KEY_VALUE,
            machineKey: { ...ROUND, id: 4, name: body.name, scope: body.scope },
          }),
          { status: 201 },
        )
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }),
  )
  return calls
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the Machine keys page (#1756)', () => {
  it('lists each key by name, scope, state and expiry, never a value', async () => {
    api([ROUND, { ...ROUND, id: 5, name: 'old gate', scope: 'self_deploy_gate', state: 'revoked' }])
    const { container } = render(<Page />)
    expect(await screen.findByText('staging round')).toBeDefined()
    expect(
      screen.getByText(/Release check · Active · expires 2027-01-28 · never used/),
    ).toBeDefined()
    expect(screen.getByText(/Self-deploy gate · Revoked/)).toBeDefined()
    expect(screen.getAllByRole('button', { name: /Revoke/ })).toHaveLength(1)
    expect(container.textContent).not.toContain('lfk_')
  })

  it('has an assistant for its one text box', async () => {
    api([])
    render(<Page />)
    await screen.findByText(m.none)
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
    expect(screen.getAllByTestId('assist')).toHaveLength(1)
  })

  it('creates a key with the scope and expiry chosen, and shows it once', async () => {
    const calls = api([])
    render(<Page />)
    await screen.findByText(m.none)
    fireEvent.change(screen.getByLabelText(m.name), { target: { value: 'gate on staging' } })
    fireEvent.change(screen.getByLabelText(m.scope), { target: { value: 'self_deploy_gate' } })
    fireEvent.change(screen.getByLabelText(m.expires), { target: { value: '90' } })
    fireEvent.click(screen.getByRole('button', { name: m.create }))
    await waitFor(() =>
      expect(calls).toEqual([
        {
          method: 'POST',
          url: '/api/panel/machine-keys',
          body: { name: 'gate on staging', scope: 'self_deploy_gate', days: 90 },
        },
      ]),
    )
    expect(await screen.findByText(KEY_VALUE)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: m.copied }))
    expect(screen.queryByText(KEY_VALUE)).toBeNull()
  })

  it('offers no expiry past 90 days', async () => {
    api([])
    render(<Page />)
    await screen.findByText(m.none)
    const values = [...(screen.getByLabelText(m.expires) as HTMLSelectElement).options].map((o) =>
      Number(o.value),
    )
    expect(Math.max(...values)).toBe(90)
  })

  it('revokes a key', async () => {
    const calls = api([ROUND])
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: `${m.revoke} staging round` }))
    await waitFor(() =>
      expect(calls).toEqual([
        { method: 'DELETE', url: '/api/panel/machine-keys/3', body: undefined },
      ]),
    )
  })
})
