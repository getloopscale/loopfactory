// @vitest-environment jsdom
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PeopleView } from '../../../shared/panel'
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
const p = en.setup.people

const ANA: PeopleView['people'][number] = {
  id: 3,
  provider: 'github',
  account: '583231',
  label: 'ana',
  role: 'requester',
  updatedAt: '2026-12-22T10:00:00.000Z',
}

/** The API, answering the list and recording every call that changes it. */
function api(people: PeopleView['people']) {
  const calls: { method: string; url: string; body?: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method !== 'GET')
        calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return new Response(JSON.stringify(method === 'GET' ? { people } : { ok: true }), {
        status: 200,
      })
    }),
  )
  return calls
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the People page', () => {
  it('lists each person with the GitHub id stored, not the login', async () => {
    api([ANA])
    render(<Page />)
    expect(await screen.findByText('ana')).toBeDefined()
    expect(screen.getByText(p.githubId('583231'))).toBeDefined()
  })

  it('says nobody is on the list yet', async () => {
    api([])
    render(<Page />)
    expect(await screen.findByText(p.none)).toBeDefined()
  })

  it('has an assistant for its text box', async () => {
    api([])
    render(<Page />)
    await screen.findByText(p.none)
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
    expect(screen.getAllByTestId('assist')).toHaveLength(1)
  })

  it('adds a person by the login typed, with the role chosen', async () => {
    const calls = api([])
    render(<Page />)
    await screen.findByText(p.none)
    fireEvent.change(screen.getByLabelText(p.accountGithub), { target: { value: ' octocat ' } })
    fireEvent.change(screen.getByLabelText(p.role), { target: { value: 'pm' } })
    fireEvent.click(screen.getByRole('button', { name: p.add }))
    await waitFor(() =>
      expect(calls).toEqual([
        {
          method: 'POST',
          url: '/api/panel/people',
          body: { provider: 'github', account: 'octocat', role: 'pm' },
        },
      ]),
    )
  })

  it('gives a person the viewer role (#1238)', async () => {
    const calls = api([])
    render(<Page />)
    await screen.findByText(p.none)
    expect(screen.getByRole('option', { name: p.roles.viewer })).toBeDefined()
    fireEvent.change(screen.getByLabelText(p.accountGithub), { target: { value: 'octocat' } })
    fireEvent.change(screen.getByLabelText(p.role), { target: { value: 'viewer' } })
    fireEvent.click(screen.getByRole('button', { name: p.add }))
    await waitFor(() =>
      expect(calls).toEqual([
        {
          method: 'POST',
          url: '/api/panel/people',
          body: { provider: 'github', account: 'octocat', role: 'viewer' },
        },
      ]),
    )
  })

  it('changes a role and removes a person', async () => {
    const calls = api([ANA])
    render(<Page />)
    await screen.findByText('ana')
    fireEvent.change(screen.getByLabelText(`${p.role} ana`), { target: { value: 'pm' } })
    await waitFor(() => expect(calls).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: `${p.remove} ana` }))
    await waitFor(() =>
      expect(calls).toEqual([
        { method: 'PATCH', url: '/api/panel/people/3', body: { role: 'pm' } },
        { method: 'DELETE', url: '/api/panel/people/3', body: undefined },
      ]),
    )
  })
})
